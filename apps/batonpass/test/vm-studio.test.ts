import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  buildInitialVmFolders,
  buildVmConfigOptions,
  buildVmDockFramePayload,
  buildVmMoreMenuItems,
  buildVmRpcRequestLine,
  captureHostTreeThumbnailWithDeps,
  computeAllowedVmStorageDirs,
  computeCompactLiveCardRect,
  computeDiskExpandOptions,
  computeVmActionAvailability,
  computeVmConfigEditMode,
  computeVmDockScreenRect,
  computeVmTakeoverUiState,
  countFolderDiffEntries,
  electronDipRectToCocoaRect,
  executeProcessTreeBranchTransition,
  expandVmSparseDiskOnDisk,
  externalVolumeVmStorageDir,
  filterMeaningfulFolderDiff,
  formatFileChangeCheckpointLabel,
  formatVmLifecycleLabel,
  getVmDiskWarning,
  GUEST_APFS_RESIZE_COMMAND,
  inspectDirtySharedFoldersAsync,
  inspectVmBundleOnDisk,
  isNoisyAutoCheckpointPath,
  isReservedVmSystemMountName,
  isSystemInboxGrantPath,
  isTimelineSenderAllowed,
  isVmStudioSenderAllowed,
  listWorkspaceFilesInGrants,
  MAX_DISK_GB,
  MAX_HOST_TREE_THUMBNAIL_B64,
  MIN_DISK_GB,
  parseVmHostNdjsonLine,
  parseVmRpcResponseLine,
  recordObservedHandoffEdits,
  RESERVED_VM_SYSTEM_MOUNT_NAMES,
  resolveVmBinaryPaths,
  runDecoupledHumanTakeover,
  toVmProgress,
  updateVmBundleConfigOnDisk,
  validateVmCustomConfig,
} from '../src/main/vm-studio-state.js';
import { shouldRedactCheckpointThumbnail } from '../src/main/vm-agent-controller.js';
import {
  CollabLandingService,
  isCollabDeskSenderAllowed,
  PARALLEL_BOUNDARY_NOTICE,
  sanitizeHostCopySessionForUi,
} from '../src/main/collab-landing-service.js';
import {
  ApfsFolderTimeMachine,
  computeVmAutoPlan,
  DEFAULT_VM_STORAGE_ROOT,
  ProcessTreeStore,
  RestoreError,
  TrajectoryStore,
  WorkspaceCoordinator,
} from '@batonpass/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

test('parseVmHostNdjsonLine parses all batonpass-vmhost NDJSON events safely and ignores malformed lines (#107)', () => {
  const prog = parseVmHostNdjsonLine(
    JSON.stringify({
      event: 'progress',
      phase: 'downloading',
      fraction: 1.4,
      bytesDone: 500_000_000,
      bytesTotal: 15_000_000_000,
      message: 'Downloading macOS Restore Image',
    }),
  );
  assert.ok(prog && prog.event === 'progress');
  assert.equal(prog.fraction, 1, 'Progress fraction must clamp to [0, 1]');
  assert.deepEqual(toVmProgress(prog), {
    phase: 'downloading',
    fraction: 1,
    bytesDone: 500_000_000,
    bytesTotal: 15_000_000_000,
    message: 'Downloading macOS Restore Image',
  });

  const installed = parseVmHostNdjsonLine(
    JSON.stringify({
      event: 'installed',
      vmDir: '/tmp/vms/default-macos',
      macosVersion: '15.4',
      diskProvisionedBytes: 64 * 1024 ** 3,
      diskUsedBytes: 18 * 1024 ** 3,
    }),
  );
  assert.ok(installed && installed.event === 'installed');
  assert.equal(installed.macosVersion, '15.4');

  const ready = parseVmHostNdjsonLine(
    JSON.stringify({
      event: 'vm_ready',
      pid: 4242,
      state: 'running',
      windowMode: 'mini',
      socketPath: '/tmp/vm.sock',
      restoredFromSavedState: true,
    }),
  );
  assert.ok(ready && ready.event === 'vm_ready');
  assert.equal(ready.restoredFromSavedState, true);
  assert.equal(ready.windowMode, 'mini');

  const st = parseVmHostNdjsonLine(
    JSON.stringify({
      event: 'state',
      state: 'paused',
      windowMode: 'mini',
      message: 'Paused by user',
    }),
  );
  assert.ok(st && st.event === 'state');
  assert.equal(st.state, 'paused');
  assert.equal(st.windowMode, 'mini');

  const errEv = parseVmHostNdjsonLine(JSON.stringify({ event: 'error', message: 'Disk full' }));
  assert.ok(errEv && errEv.event === 'error');
  assert.equal(errEv.message, 'Disk full');

  const uiAct = parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'open_studio' }));
  assert.deepEqual(uiAct, { event: 'ui_action', action: 'open_studio' });
  assert.deepEqual(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'redock' })),
    { event: 'ui_action', action: 'redock' },
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'expand_from_mini' })),
    { event: 'ui_action', action: 'expand_from_mini' },
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(
      JSON.stringify({ event: 'ui_action', action: 'human_takeover_input', trigger: 'pointer' }),
    ),
    { event: 'ui_action', action: 'human_takeover_input', trigger: 'pointer' },
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(
      JSON.stringify({ event: 'ui_action', action: 'human_takeover_input', trigger: 'wheel' }),
    ),
    { event: 'ui_action', action: 'human_takeover_input', trigger: 'wheel' },
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(
      JSON.stringify({ event: 'ui_action', action: 'human_takeover_input', trigger: 'invalid' }),
    ),
    { event: 'ui_action', action: 'human_takeover_input' },
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'hover_brake', active: true })),
    { event: 'ui_action', action: 'hover_brake', active: true },
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'hover_brake', active: false })),
    { event: 'ui_action', action: 'hover_brake', active: false },
  );
  assert.equal(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'hover_brake', active: 1 })),
    null,
    'hover_brake requires strict boolean active',
  );
  assert.equal(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'hover_brake' })),
    null,
    'hover_brake missing active must be rejected',
  );
  // Wave 2 spatial UI actions (#225)
  assert.deepEqual(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'spatial_directive',
        rect: { nx: 0.1, ny: 0.2, nw: 0.3, nh: 0.4 },
        instruction: '点击这个蓝色提交按钮',
      }),
    ),
    {
      event: 'ui_action',
      action: 'spatial_directive',
      rect: { nx: 0.1, ny: 0.2, nw: 0.3, nh: 0.4 },
      instruction: '点击这个蓝色提交按钮',
    },
  );
  assert.equal(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'spatial_directive',
        rect: { nx: 0.1, ny: 0.2, nw: 0.3, nh: 0.4 },
        instruction: '   ',
      }),
    ),
    null,
    'Blank spatial_directive instruction must be rejected',
  );
  assert.equal(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'spatial_directive',
        rect: { nx: 0.1, ny: 0.2, nw: 0.3, nh: 0.4 },
        instruction: 'x'.repeat(201),
      }),
    ),
    null,
    'Oversized spatial_directive instruction (>200 chars) must be rejected',
  );
  assert.equal(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'spatial_directive',
        rect: { nx: 0.8, ny: 0.2, nw: 0.3, nh: 0.4 },
        instruction: 'out of bounds',
      }),
    ),
    null,
    'Out-of-bounds rect (nx+nw > 1) must be rejected',
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'spatial_fence_add',
        kind: 'deny',
        rect: { nx: 0.5, ny: 0.5, nw: 0.4, nh: 0.4 },
        label: '财务禁区',
      }),
    ),
    {
      event: 'ui_action',
      action: 'spatial_fence_add',
      kind: 'deny',
      rect: { nx: 0.5, ny: 0.5, nw: 0.4, nh: 0.4 },
      label: '财务禁区',
    },
  );
  assert.equal(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'spatial_fence_add',
        kind: 'invalid',
        rect: { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 },
      }),
    ),
    null,
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'spatial_clear_spatial' })),
    { event: 'ui_action', action: 'spatial_clear_spatial' },
  );
  assert.deepEqual(
    parseVmHostNdjsonLine(
      JSON.stringify({ event: 'ui_action', action: 'spatial_tool_changed', tool: 'allowFence' }),
    ),
    { event: 'ui_action', action: 'spatial_tool_changed', tool: 'allowFence' },
  );
  assert.equal(
    parseVmHostNdjsonLine(
      JSON.stringify({ event: 'ui_action', action: 'spatial_tool_changed', tool: 'eraser' }),
    ),
    null,
  );
  // Wave 3 Permeable File Membrane drop event (#237)
  assert.deepEqual(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'membrane_file_drop',
        paths: ['/tmp/report.pdf', '/tmp/assets'],
      }),
    ),
    {
      event: 'ui_action',
      action: 'membrane_file_drop',
      paths: ['/tmp/report.pdf', '/tmp/assets'],
    },
  );
  assert.equal(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'membrane_file_drop', paths: [] })),
    null,
    'Empty membrane_file_drop paths must be rejected',
  );
  assert.equal(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'membrane_file_drop',
        paths: Array.from({ length: 13 }, (_, i) => `/tmp/f${i}.txt`),
      }),
    ),
    null,
    'membrane_file_drop with >12 paths must be rejected',
  );
  assert.equal(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'membrane_file_drop',
        paths: ['relative/path.txt'],
      }),
    ),
    null,
    'Relative path in membrane_file_drop must be rejected',
  );
  assert.equal(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'membrane_file_drop',
        paths: ['/tmp/bad\0file.txt'],
      }),
    ),
    null,
    'NUL byte in membrane_file_drop path must be rejected',
  );
  // Wave 3.5 through-glass dragout confirmation event (#249)
  assert.deepEqual(
    parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ui_action',
        action: 'membrane_file_dragout',
        fileNames: ['report.pdf', 'Q4 预算.xlsx'],
      }),
    ),
    {
      event: 'ui_action',
      action: 'membrane_file_dragout',
      fileNames: ['report.pdf', 'Q4 预算.xlsx'],
    },
  );
  for (const badNames of [
    [],
    Array.from({ length: 9 }, (_, i) => `f${i}.txt`),
    ['../etc/passwd'],
    ['subdir/file.txt'],
    ['back\\slash.txt'],
    ['.'],
    ['..'],
    ['bad\0name.txt'],
    ['   '],
    ['x'.repeat(161)],
  ]) {
    assert.equal(
      parseVmHostNdjsonLine(
        JSON.stringify({ event: 'ui_action', action: 'membrane_file_dragout', fileNames: badNames }),
      ),
      null,
      `Invalid membrane_file_dragout fileNames must be rejected: ${JSON.stringify(badNames)}`,
    );
  }
  assert.equal(parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'unknown' })), null);

  // Non-JSON, malformed, or unknown events return null without throwing
  assert.equal(parseVmHostNdjsonLine(''), null);
  assert.equal(parseVmHostNdjsonLine('[debug] noisy log line'), null);
  assert.equal(parseVmHostNdjsonLine('{"event":"unknown"}'), null);
  assert.equal(parseVmHostNdjsonLine('{"event":"state","state":"bogus"}'), null);
  assert.equal(parseVmHostNdjsonLine('{broken json'), null);
});

test('isVmStudioSenderAllowed strictly gates VM Studio IPC to exact trusted mainFrame and URL (#107)', () => {
  assert.equal(
    isVmStudioSenderAllowed({
      senderId: 42,
      expectedSenderId: 42,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/vm-studio.html',
    }),
    true,
  );
  assert.equal(
    isVmStudioSenderAllowed({
      senderId: 99,
      expectedSenderId: 42,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/vm-studio.html',
    }),
    false,
    'Mismatched webContents senderId must be rejected',
  );
  assert.equal(
    isVmStudioSenderAllowed({
      senderId: 42,
      expectedSenderId: 42,
      isMainFrame: false,
      frameUrl: 'batonpass://ui/vm-studio.html',
    }),
    false,
    'Subframe caller must be rejected',
  );
  assert.equal(
    isVmStudioSenderAllowed({
      senderId: 42,
      expectedSenderId: 42,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/glass.html',
    }),
    false,
    'Other trusted UI page must not call VM Studio IPC',
  );
  assert.equal(
    isVmStudioSenderAllowed({
      senderId: 42,
      expectedSenderId: 42,
      isMainFrame: true,
      frameUrl: 'https://evil.example/vm-studio.html',
    }),
    false,
    'Untrusted external web origin must be rejected',
  );
  assert.equal(
    isVmStudioSenderAllowed({
      senderId: 42,
      expectedSenderId: null,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/vm-studio.html',
    }),
    false,
  );
});

test('computeVmActionAvailability, buildVmRpcRequestLine, and resolveVmBinaryPaths work deterministically (#107)', () => {
  // Not installed + supported host -> canInstall only
  const notInstalled = computeVmActionAvailability({
    state: 'not_installed',
    hasSavedState: false,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: false,
  });
  assert.equal(notInstalled.canInstall, true);
  assert.equal(notInstalled.canStart, false);
  assert.equal(notInstalled.canSwitchWindowMode, false);

  // Downloading -> canCancelInstall only
  const downloading = computeVmActionAvailability({
    state: 'downloading',
    hasSavedState: false,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: false,
  });
  assert.equal(downloading.canInstall, false);
  assert.equal(downloading.canCancelInstall, true);
  assert.equal(downloading.canStart, false);

  // Installed & running -> pause/suspend/stop/window_mode enabled, install/start disabled
  const running = computeVmActionAvailability({
    state: 'running',
    hasSavedState: false,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: true,
  });
  assert.equal(running.canInstall, false);
  assert.equal(running.canStart, false);
  assert.equal(running.canPause, true);
  assert.equal(running.canResume, false);
  assert.equal(running.canSuspend, true);
  assert.equal(running.canStop, true);
  assert.equal(running.canSwitchWindowMode, true);

  // Installed & suspended -> canStart (resume from saved state) enabled, canSnapshotVm locked
  const suspended = computeVmActionAvailability({
    state: 'suspended',
    hasSavedState: true,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: true,
  });
  assert.equal(suspended.canStart, true);
  assert.equal(suspended.canPause, false);
  assert.equal(suspended.canSnapshotVm, false, 'Suspended VM with state.vzsave must not allow disk snapshot');

  // Installed & cleanly stopped (no state.vzsave) -> canSnapshotVm enabled (#134)
  const stoppedClean = computeVmActionAvailability({
    state: 'stopped',
    hasSavedState: false,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: true,
  });
  assert.equal(stoppedClean.canStart, true);
  assert.equal(stoppedClean.canSnapshotVm, true);

  // Installed & stopped WITH stray state.vzsave -> canSnapshotVm locked
  const stoppedWithSave = computeVmActionAvailability({
    state: 'stopped',
    hasSavedState: true,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: true,
  });
  assert.equal(stoppedWithSave.canSnapshotVm, false);

  // Missing binary or unsupported host -> cannot install or start
  const noBin = computeVmActionAvailability({
    state: 'not_installed',
    hasSavedState: false,
    vmHostBinaryReady: false,
    virtualizationSupported: true,
    hasInstalledImage: false,
  });
  assert.equal(noBin.canInstall, false);

  assert.equal(formatVmLifecycleLabel('running'), '运行中');
  assert.equal(formatVmLifecycleLabel('suspended'), '已挂起');

  const rpcLine = buildVmRpcRequestLine(7, 'tok_secret', 'vm.set_folders', {
    folders: [{ mountName: 'work', hostPath: '/tmp/work', readOnly: true }],
  });
  assert.ok(rpcLine.endsWith('\n'));
  const parsedRpc = JSON.parse(rpcLine) as { id: number; token: string; method: string; params: unknown };
  assert.equal(parsedRpc.id, 7);
  assert.equal(parsedRpc.token, 'tok_secret');
  assert.equal(parsedRpc.method, 'vm.set_folders');

  const bins = resolveVmBinaryPaths({ moduleDir: path.join(appRoot, 'src', 'main') });
  assert.match(bins.vmHostBin, /packages\/macos-vm\/bin\/batonpass-vmhost$/);
  assert.match(bins.cloneBin, /packages\/macos-vm\/bin\/batonpass-clone$/);
});

test('VM Studio enforces protocol-scheme whitelist, strict CSP, env-only VM token, hot folder sync, and ZERO MCP exposure (#107)', () => {
  // 1. protocol-scheme.ts whitelists all /vm-studio.* assets and dist/ui contains them
  const protoSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'protocol-scheme.ts'), 'utf8');
  for (const asset of ['/vm-studio.html', '/vm-studio.css', '/vm-studio.js']) {
    assert.ok(protoSrc.includes(`'${asset}'`), `protocol-scheme.ts ALLOWED_FILES missing ${asset}`);
    assert.ok(
      fs.existsSync(path.join(appRoot, 'dist', 'ui', asset.slice(1))),
      `dist/ui missing compiled ${asset.slice(1)}`,
    );
  }

  // 2. vm-studio.js never uses innerHTML
  const studioJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.js'), 'utf8');
  assert.ok(!/innerHTML/i.test(studioJs), 'vm-studio.js must never use innerHTML');

  // 3. vm-manager.ts passes BATONPASS_VM_TOKEN strictly via env (never CLI args), verifies UDS socket,
  //    pins native dialog IPSW path, locks studioWindow nav/popups, checks RPC id + token redaction,
  //    uses lstatSync on VM disk/config, and aligns external volume storageDir with computeVmAutoPlan (#111)
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  assert.match(vmMgrSrc, /BATONPASS_VM_TOKEN:\s*token/);
  assert.ok(!/'--token'/.test(vmMgrSrc), 'vm-manager.ts must never pass VM token on CLI argv');
  assert.match(vmMgrSrc, /st\.isSocket\(\)/);
  assert.match(vmMgrSrc, /lastPickedIpswPath/);
  assert.match(vmMgrSrc, /sendVmRpc\('vm\.set_folders'/);
  assert.match(vmMgrSrc, /isVmStudioSenderAllowed/);
  assert.match(vmMgrSrc, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
  assert.match(vmMgrSrc, /will-navigate/);
  assert.match(vmMgrSrc, /will-redirect/);
  assert.match(vmMgrSrc, /parseVmRpcResponseLine/);
  assert.match(vmMgrSrc, /\[REDACTED\]/);
  assert.match(vmMgrSrc, /inspectVmBundleOnDisk/);
  assert.match(vmMgrSrc, /userSelectedStorageDir/);

  // Verify runPreflight ingests res.profile BEFORE throwing on res.ok === false (#114 #3)
  const profileIdx = vmMgrSrc.indexOf('if (res.profile && typeof res.profile === \'object\')');
  const resOkFailIdx = vmMgrSrc.indexOf('if (res.ok === false)');
  assert.ok(
    profileIdx > 0 && resOkFailIdx > profileIdx,
    'runPreflight must ingest res.profile & recompute plan before checking res.ok === false',
  );

  // Verify external APFS volume path from computeVmAutoPlan is accepted by computeAllowedVmStorageDirs (#111 #1)
  const lowDiskProfile = {
    arch: 'arm64',
    osVersion: '15.4',
    cpuCores: 10,
    memoryBytes: 16 * 1024 ** 3,
    freeDiskBytes: 20 * 1024 ** 3,
    virtualizationSupported: true,
    swiftAvailable: true,
    volumes: [
      { name: 'Macintosh HD', path: '/', freeBytes: 20 * 1024 ** 3, isExternal: false, isApfs: true },
      { name: 'FastSSD', path: '/Volumes/FastSSD', freeBytes: 500 * 1024 ** 3, isExternal: true, isApfs: true },
    ],
  };
  const autoPlan = computeVmAutoPlan(lowDiskProfile);
  assert.equal(autoPlan.storageDir, externalVolumeVmStorageDir('/Volumes/FastSSD'));
  const allowedDirs = computeAllowedVmStorageDirs(lowDiskProfile.volumes, DEFAULT_VM_STORAGE_ROOT);
  assert.equal(
    allowedDirs.has(autoPlan.storageDir),
    true,
    'computeVmAutoPlan external SSD storageDir MUST be accepted by setStorageDir allowlist',
  );

  // 4. SeatManager (BatonPassBackend exposed to MCP) MUST NEVER expose host-admin VM, clipboard, or folder-grant methods!
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  assert.ok(
    !/FolderGrantStore|ApfsFolderTimeMachine|VmDiskSnapshotManager|SharedFolderChangeRadar|buildFolderHandoffBrief|expandVmSparseDiskOnDisk|gpt-relocate|relocateTrailingRecoveryPartitionInFd|inspectGptRecoveryLayout|sendClipboardToGuest|guest\.set_clipboard|guest\.probe_point|guest\.probe_region|guest\.get_selected_files|guest\.read_file_chunk|clipboard\.readText|VmManager|vm\.set_folders|vm\.agent_overlay|vm\.set_mini_loupe|vm\.set_spatial_tool|vm\.set_spatial_state|vm\.set_membrane_hud|vm\.snapshot_|vm\.folder_handoff_|vm\.expand_disk|vm\.relocate_recovery|vm\.copy_disk_resize_cmd|hover_brake|mini_loupe|batonpass:commit:takeover|assessVmGuiClickRisk|evaluateVmSpatialGeofence|addSpatialFence|addSpatialDirective|clearSpatialState|ingestHostPathsIntoMembraneInbox|resolveMembraneInboxDir|ensureMembraneInboxDir|CoEditMembraneTracker|detectCoEditCommandConflict|membrane_file_drop|membrane_file_dragout|membrane-inbox|recordMembraneDrops|Menu\.buildFromTemplate|popupVmMoreMenu|--folders-json|startInstall/.test(
      seatMgrSrc,
    ),
    'SeatManager / MCP backend must have ZERO host-admin VM, clipboard, or folder-grant exposure',
  );

  // 5. index.ts initializes VmManager and shuts it down cleanly before exit/relaunch
  const indexSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'index.ts'), 'utf8');
  assert.match(indexSrc, /new VmManager\(/);
  assert.match(indexSrc, /vmManager\?\.shutdown\(\)/);
});

test('parseVmRpcResponseLine extracts JSON-RPC 2.0 error objects cleanly and enforces id matching (#114 #1)', () => {
  // Standard ControlServer.swift error object — must NOT become "[object Object]"
  const objErr = parseVmRpcResponseLine(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      ok: false,
      error: { code: -32010, message: 'Refusing sensitive directory: ~/.ssh' },
    }),
    7,
    'vm.set_folders',
  );
  assert.equal(objErr.ok, false);
  if (!objErr.ok) {
    assert.equal(objErr.error, 'Refusing sensitive directory: ~/.ssh');
    assert.ok(!objErr.error.includes('[object Object]'));
  }

  // JSON-RPC 2.0 error envelope without explicit ok field
  const noOkErr = parseVmRpcResponseLine(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32600, message: 'Request line exceeds 1 MiB limit' },
    }),
    7,
    'vm.status',
  );
  assert.equal(noOkErr.ok, false);
  if (!noOkErr.ok) {
    assert.equal(noOkErr.error, 'Request line exceeds 1 MiB limit');
  }

  // Plain string error fallback
  const strErr = parseVmRpcResponseLine(
    JSON.stringify({ id: 7, ok: false, error: 'VM not running' }),
    7,
    'vm.pause',
  );
  assert.deepEqual(strErr, { ok: false, error: 'VM not running' });

  // Mismatched response id must fail closed
  const badId = parseVmRpcResponseLine(
    JSON.stringify({ jsonrpc: '2.0', id: 8, ok: true, result: { state: 'paused' } }),
    7,
    'vm.pause',
  );
  assert.equal(badId.ok, false);
  if (!badId.ok) {
    assert.match(badId.error, /Mismatched VM RPC response id/);
  }

  // Valid success envelope
  const okResp = parseVmRpcResponseLine(
    JSON.stringify({ jsonrpc: '2.0', id: 7, ok: true, result: { ok: true, state: 'paused' } }),
    7,
    'vm.pause',
  );
  assert.deepEqual(okResp, { ok: true, result: { ok: true, state: 'paused' } });
});

test('inspectVmBundleOnDisk rejects half-installed bundles and symlinks (#111 #4, #114 #2)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vm-bundle-test-'));
  try {
    // 1. Half-installed state: disk.img + AuxiliaryStorage.img exist, but vm-config.json not yet written
    fs.writeFileSync(path.join(tmpDir, 'disk.img'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(tmpDir, 'AuxiliaryStorage.img'), Buffer.alloc(512));
    const half = inspectVmBundleOnDisk(tmpDir);
    assert.equal(half.installed, false, 'Interrupted install without vm-config.json must NOT be marked installed');

    // 2. Complete install: vm-config.json atomically written after VZMacOSInstaller finishes
    fs.writeFileSync(
      path.join(tmpDir, 'vm-config.json'),
      JSON.stringify({ macosVersion: '15.4.0', cpuCount: 4, memoryBytes: 6 * 1024 ** 3 }),
    );
    const full = inspectVmBundleOnDisk(tmpDir);
    assert.equal(full.installed, true);
    assert.equal(full.macosVersion, '15.4.0');
    assert.equal(full.cpuCount, 4);
    assert.equal(full.memoryBytes, 6 * 1024 ** 3);
    assert.equal(full.hasSavedState, false);

    // 3. Symlinked vm-config.json must be refused
    const symDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vm-sym-test-'));
    try {
      fs.writeFileSync(path.join(symDir, 'disk.img'), Buffer.alloc(4096));
      fs.writeFileSync(path.join(symDir, 'AuxiliaryStorage.img'), Buffer.alloc(512));
      fs.symlinkSync(path.join(tmpDir, 'vm-config.json'), path.join(symDir, 'vm-config.json'));
      const sym = inspectVmBundleOnDisk(symDir);
      assert.equal(sym.installed, false, 'Symlinked vm-config.json must be rejected');
    } finally {
      fs.rmSync(symDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VM Studio opens strictly above Glass/Mini-HUD (modal-panel) and exposes adaptive presets & safe clamping (#123)', () => {
  // 1. VM Studio window layering & modal dialog parenting (#123 #1)
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  assert.match(vmMgrSrc, /setAlwaysOnTop\(true,\s*'modal-panel'\)/);
  assert.match(vmMgrSrc, /\.moveTop\(\)/);
  assert.match(vmMgrSrc, /dialog\.showOpenDialog\(this\.studioWindow,/);
  assert.match(vmMgrSrc, /case 'vm\.set_config':/);

  // 2. Dynamic 3-tier presets & legal options across 8 GB / 16 GB / 32 GB Macs (#123 #2)
  const GIB = 1024 ** 3;
  const mac16Profile = {
    arch: 'arm64',
    osVersion: '15.4',
    cpuCores: 10,
    memoryBytes: 16 * GIB,
    freeDiskBytes: 80 * GIB,
    virtualizationSupported: true,
    swiftAvailable: true,
    volumes: [{ name: 'Macintosh HD', path: '/', freeBytes: 80 * GIB, isExternal: false, isApfs: true }],
  };
  const plan16 = computeVmAutoPlan(mac16Profile);
  const opts16 = buildVmConfigOptions(mac16Profile, plan16, null);
  const eco16 = opts16.presets.find((p) => p.id === 'eco')!;
  const bal16 = opts16.presets.find((p) => p.id === 'balanced')!;
  const perf16 = opts16.presets.find((p) => p.id === 'performance')!;
  assert.equal(eco16.cpuCount, 4);
  assert.equal(eco16.memoryGb, 4);
  assert.equal(eco16.diskGb, 32);
  assert.equal(bal16.cpuCount, plan16.cpuCount);
  assert.equal(bal16.memoryGb, Math.round(plan16.memoryBytes / GIB));
  assert.equal(perf16.cpuCount, 8);
  assert.equal(perf16.memoryGb, 8);
  assert.equal(perf16.diskGb, 80);
  assert.ok(opts16.cpuOptions.includes(4) && opts16.cpuOptions.includes(8));
  assert.ok(opts16.memoryGbOptions.includes(4) && opts16.memoryGbOptions.includes(6) && opts16.memoryGbOptions.includes(8));
  assert.ok(!opts16.memoryGbOptions.includes(16), '16 GB Mac must not offer 16 GB VM RAM');
  assert.equal(opts16.minDiskGb, MIN_DISK_GB);
  assert.equal(opts16.maxDiskGb, MAX_DISK_GB);
  assert.deepEqual(opts16.diskGbOptions, [24, 32, 40, 48, 64, 80, 96, 128]);

  const mac8Profile = {
    ...mac16Profile,
    cpuCores: 8,
    memoryBytes: 8 * GIB,
  };
  const plan8 = computeVmAutoPlan(mac8Profile);
  const opts8 = buildVmConfigOptions(mac8Profile, plan8, null);
  assert.equal(opts8.presets.find((p) => p.id === 'eco')?.memoryGb, 4);
  assert.equal(opts8.presets.find((p) => p.id === 'performance')?.memoryGb, 4);
  assert.ok(opts8.maxMemoryGb <= 6);

  const mac32Profile = {
    ...mac16Profile,
    cpuCores: 12,
    memoryBytes: 32 * GIB,
    freeDiskBytes: 200 * GIB,
  };
  const plan32 = computeVmAutoPlan(mac32Profile);
  const opts32 = buildVmConfigOptions(mac32Profile, plan32, null);
  assert.equal(opts32.presets.find((p) => p.id === 'performance')?.memoryGb, 16);

  // 3. validateVmCustomConfig strictly clamps untrusted / out-of-bounds renderer input
  const clampedHigh = validateVmCustomConfig(
    { cpuCount: 999, memoryGb: 512, diskGb: 9999 },
    mac16Profile,
    null,
    plan16,
  );
  assert.equal(clampedHigh.cpuCount, opts16.maxCpu);
  assert.equal(clampedHigh.memoryGb, opts16.maxMemoryGb);
  assert.equal(clampedHigh.diskGb, opts16.maxDiskGb);

  const clampedLow = validateVmCustomConfig(
    { cpuCount: -5, memoryGb: 1, diskGb: 10 },
    mac16Profile,
    null,
    plan16,
  );
  assert.equal(clampedLow.cpuCount, opts16.minCpu);
  assert.equal(clampedLow.memoryGb, opts16.minMemoryGb);
  assert.equal(clampedLow.diskGb, 24);

  // Arbitrary custom integer GB in 24..512 (e.g. 24, 50, 256, 512) must be preserved accurately (#130)
  for (const customDisk of [24, 50, 256, 512]) {
    const customCfg = validateVmCustomConfig(
      { cpuCount: 4, memoryGb: 6, diskGb: customDisk },
      mac16Profile,
      null,
      plan16,
    );
    assert.equal(customCfg.diskGb, customDisk);
    assert.equal(customCfg.diskSizeBytes, customDisk * GIB);
  }
  assert.equal(
    validateVmCustomConfig({ cpuCount: 4, memoryGb: 6, diskGb: 999 }, mac16Profile, null, plan16).diskGb,
    512,
  );

  // Amber warning strictly when diskGb < 32 GB (#130)
  const warn24 = getVmDiskWarning(24);
  assert.ok(warn24 && /32 GB/.test(warn24) && /20 GB/.test(warn24));
  assert.ok(getVmDiskWarning(31));
  assert.equal(getVmDiskWarning(32), null);
  assert.equal(getVmDiskWarning(64), null);

  // UI exposes custom integer disk input & warning container with zero innerHTML (#130)
  const studioHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.html'), 'utf8');
  assert.match(studioHtml, /id="cfg-disk-input"[\s\S]*?min="24"[\s\S]*?max="512"/);
  assert.match(studioHtml, /id="vm-disk-warning"/);

  // #134 Whole-VM golden snapshots, folder change radar, HUD sync & backward-compatible UI guards
  assert.match(vmMgrSrc, /new VmDiskSnapshotManager\(/);
  assert.match(vmMgrSrc, /new SharedFolderChangeRadar\(/);
  assert.match(vmMgrSrc, /case 'vm\.snapshot_create':/);
  assert.match(vmMgrSrc, /case 'vm\.snapshot_restore':/);
  assert.match(vmMgrSrc, /case 'vm\.snapshot_delete':/);
  assert.match(vmMgrSrc, /sendVmRpc\('vm\.set_hud_info'/);
  assert.match(vmMgrSrc, /ev\.event === 'ui_action'/);
  assert.match(vmMgrSrc, /this\.folderRadar\.stopAll\(\)/);
  assert.match(vmMgrSrc, /private vmSnapshotBusy = false;/);
  assert.ok(
    (vmMgrSrc.match(/if \(this\.vmSnapshotBusy\)/g) ?? []).length >= 7,
    'vmSnapshotBusy must mutually exclude setStorageDir, setVmConfig, startInstall, startVm, and snapshot create/restore/delete (#140)',
  );

  const studioJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.js'), 'utf8');
  assert.match(studioHtml, /id="vm-snapshots-box"/);
  assert.match(studioHtml, /id="btn-vm-snap-create"/);
  assert.match(studioHtml, /id="vm-snap-drawer"/);
  assert.match(studioHtml, /id="folder-radar-summary"/);
  assert.match(studioJs, /Array\.isArray\(payload\.vmSnapshots\)/);
  assert.match(studioJs, /Array\.isArray\(payload\.folderChanges\)/);
  assert.match(studioJs, /folder-change-pill/);
  assert.ok(!/innerHTML/i.test(studioJs), 'vm-studio.js must never use innerHTML');

  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  assert.match(glassJs, /vmFolderChangedCount/);
  assert.match(glassJs, /🖥 macOS · \$\{changed\}/);

  // #147 VM shared-folder handoff brief IPC, human-only clipboard copy, baseline snapshot & UI controls
  assert.match(vmMgrSrc, /case 'vm\.folder_handoff_brief':/);
  assert.match(vmMgrSrc, /case 'vm\.folder_handoff_copy':/);
  assert.match(vmMgrSrc, /clipboard\.writeText\(brief\.promptText\)/);
  assert.match(vmMgrSrc, /workspaceCoordinator\.createSnapshot\(g\.id,\s*'交接基线'/);
  assert.match(vmMgrSrc, /private folderHandoffBusy = false;/);

  const studioPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'vm-studio-preload.cts'),
    'utf8',
  );
  assert.match(studioPreload, /action:\s*'vm\.folder_handoff_brief'/);
  assert.match(studioPreload, /action:\s*'vm\.folder_handoff_copy'/);

  assert.match(studioHtml, /id="btn-handoff-all"/);
  assert.match(studioHtml, /id="btn-diff-handoff"/);
  assert.match(studioHtml, /id="handoff-drawer"/);
  assert.match(studioHtml, /id="handoff-preview"/);
  assert.match(studioHtml, /id="btn-handoff-copy-only"/);
  assert.match(studioHtml, /id="btn-handoff-copy-baseline"/);
  assert.match(studioJs, /folder-handoff-btn/);
  assert.match(studioJs, /handoffPreview\.textContent/);

  const clampedNan = validateVmCustomConfig(
    { cpuCount: Number.NaN, memoryGb: Number.POSITIVE_INFINITY, diskGb: 'evil' },
    mac16Profile,
    null,
    plan16,
  );
  assert.equal(clampedNan.cpuCount, bal16.cpuCount);
  assert.equal(clampedNan.memoryGb, bal16.memoryGb);
  assert.equal(clampedNan.diskGb, bal16.diskGb);

  // 4. Lifecycle edit modes: all -> cpu_mem_only (stopped) -> locked (running/paused/suspended)
  assert.equal(computeVmConfigEditMode('not_installed', false), 'all');
  assert.equal(computeVmConfigEditMode('downloading', false), 'locked');
  assert.equal(computeVmConfigEditMode('stopped', true), 'cpu_mem_only');
  assert.equal(computeVmConfigEditMode('stopped', true, true), 'locked', 'Present state.vzsave must hard-lock config edits');
  assert.equal(computeVmConfigEditMode('running', true), 'locked');
  assert.equal(computeVmConfigEditMode('paused', true), 'locked');
  assert.equal(computeVmConfigEditMode('suspended', true), 'locked');

  // 5. Stopped-state atomic vm-config.json update preserves diskSizeBytes & other fields, enforces 0600, rejects symlinks
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vm-cfg-edit-'));
  try {
    const cfgPath = path.join(tmpDir, 'vm-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        vmId: 'default-macos',
        name: 'BatonPass Isolated macOS',
        cpuCount: 4,
        memoryBytes: 6 * GIB,
        diskSizeBytes: 64 * GIB,
        macosVersion: '15.4.0',
        buildVersion: '24E100',
        installedAt: 1700000000000,
      }),
      { mode: 0o600 },
    );

    const updated = updateVmBundleConfigOnDisk(tmpDir, {
      cpuCount: 8,
      memoryBytes: 8 * GIB,
    });
    assert.equal(updated.cpuCount, 8);
    assert.equal(updated.memoryBytes, 8 * GIB);
    assert.equal(updated.diskSizeBytes, 64 * GIB);

    const st = fs.lstatSync(cfgPath);
    assert.equal(st.mode & 0o777, 0o600, 'Updated vm-config.json must stay 0600');
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    assert.equal(saved.cpuCount, 8);
    assert.equal(saved.memoryBytes, 8 * GIB);
    assert.equal(saved.diskSizeBytes, 64 * GIB, 'diskSizeBytes must stay locked and untouched');
    assert.equal(saved.vmId, 'default-macos');
    assert.equal(saved.buildVersion, '24E100');

    // Non-finite patch values must be rejected before writing JSON
    assert.throws(
      () => updateVmBundleConfigOnDisk(tmpDir, { cpuCount: Number.NaN, memoryBytes: 4 * GIB }),
      /non-finite/i,
    );

    // Symlinked vm-config.json MUST be refused!
    const symDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vm-cfg-sym-'));
    try {
      fs.symlinkSync(cfgPath, path.join(symDir, 'vm-config.json'));
      assert.throws(
        () => updateVmBundleConfigOnDisk(symDir, { cpuCount: 4, memoryBytes: 4 * GIB }),
        /ELOOP|symlink|regular/i,
      );
    } finally {
      fs.rmSync(symDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Docked macOS tab computes exact Electron->Cocoa screen geometry, coalesces vm.set_dock_frame, and preserves zero MCP exposure (#154)', () => {
  // 1. Viewport screen rect calculation from main glass contentBounds
  const vp = computeVmDockScreenRect({ x: 100, y: 80, width: 1040, height: 780 });
  assert.deepEqual(vp, { x: 104, y: 154, width: 1032, height: 672 });
  assert.equal(computeVmDockScreenRect({ x: 0, y: 0, width: 150, height: 150 }), null);
  assert.equal(computeVmDockScreenRect({ x: Number.NaN, y: 0, width: 1040, height: 780 }), null);

  // 2. Electron DIP (top-left origin) -> macOS Cocoa NSRect (bottom-left origin) parity
  const cocoa = electronDipRectToCocoaRect(vp!, 982);
  assert.deepEqual(cocoa, {
    x: 104,
    y: 982 - (154 + 672),
    width: 1032,
    height: 672,
  });
  // Secondary monitor positioned left of primary (negative x) converts cleanly
  assert.deepEqual(
    electronDipRectToCocoaRect({ x: -1200, y: 100, width: 800, height: 600 }, 982),
    { x: -1200, y: 282, width: 800, height: 600 },
  );
  assert.equal(electronDipRectToCocoaRect(vp!, 0), null);

  // 3. buildVmDockFramePayload visibility rules across surfaces & display modes
  const dockedMacVisible = buildVmDockFramePayload({
    docked: true,
    activeSurface: 'macos',
    displayMode: 'full',
    viewport: vp,
    pinnedOnTop: true,
  });
  assert.deepEqual(dockedMacVisible, {
    docked: true,
    visible: true,
    x: 104,
    y: 154,
    width: 1032,
    height: 672,
    pinnedOnTop: true,
    compactCard: false,
  });

  // Switching to a Web tab hides docked VM (visible: false) without detaching or stopping it!
  const dockedWebHidden = buildVmDockFramePayload({
    docked: true,
    activeSurface: 'web',
    displayMode: 'full',
    viewport: vp,
    pinnedOnTop: false,
  });
  assert.equal(dockedWebHidden.docked, true);
  assert.equal(dockedWebHidden.visible, false);
  assert.equal(dockedWebHidden.pinnedOnTop, false);

  // Hiding main window hides docked VM cleanly
  const dockedWinHidden = buildVmDockFramePayload({
    docked: true,
    activeSurface: 'macos',
    displayMode: 'hidden',
    viewport: vp,
    pinnedOnTop: true,
  });
  assert.equal(dockedWinHidden.visible, false);

  // Undocked standalone mode keeps VM visible with native HUD bar
  const undocked = buildVmDockFramePayload({
    docked: false,
    activeSurface: 'web',
    displayMode: 'hidden',
    viewport: vp,
    pinnedOnTop: true,
  });
  assert.equal(undocked.docked, false);
  assert.equal(undocked.visible, true);

  // 4. VmManager single-flight coalesced dock sync & UI action wiring
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  assert.match(vmMgrSrc, /'vm\.set_dock_frame'/);
  assert.match(vmMgrSrc, /private dockSyncInFlight = false;/);
  assert.match(vmMgrSrc, /private pendingDockPayload:/);
  assert.match(vmMgrSrc, /ev\.action === 'redock' \|\| \(ev\.action === 'expand_from_mini' && this\.vmDocked\)/);
  assert.match(vmMgrSrc, /!this\.vmDocked \|\|\s*this\.windowMode === 'mini'/);
  assert.match(vmMgrSrc, /if \(this\.lastHostDockCtx\?\.viewport\)/);
  assert.match(vmMgrSrc, /detachVmToStandalone/);
  assert.match(vmMgrSrc, /redockVmToMainGlass/);

  // 5. Glass UI first-class 🖥 macOS tab, dual toolbar, inline stage & strict zero innerHTML
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const glassPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'glass-preload.cts'),
    'utf8',
  );
  assert.match(glassHtml, /id="tab-macos"/);
  assert.match(glassHtml, /id="macos-toolbar"/);
  assert.match(glassHtml, /id="macos-stage"/);
  assert.match(glassPreload, /action:\s*'select_surface'/);
  assert.match(glassPreload, /action:\s*'vm_action'/);
  assert.ok(!/innerHTML/i.test(glassJs), 'glass.js must never use innerHTML');
});

test('macOS tab Takeover / Handoff state machine, vm.set_human_control RPC, APFS baseline & focus return (#164)', () => {
  // 1. Pure UI state machine across running/paused/stopped/suspended
  assert.deepEqual(computeVmTakeoverUiState('running', false), {
    frameState: 'Agent',
    pillText: '● AGENT',
    pillState: 'running',
    canTakeover: true,
    canHandoff: false,
  });
  assert.deepEqual(computeVmTakeoverUiState('running', true), {
    frameState: 'Human',
    pillText: '○ YOU',
    pillState: 'human',
    canTakeover: false,
    canHandoff: true,
  });
  assert.deepEqual(computeVmTakeoverUiState('paused', false), {
    frameState: 'Paused',
    pillText: '⏸ PAUSED',
    pillState: 'paused',
    canTakeover: true,
    canHandoff: true,
  });
  assert.deepEqual(computeVmTakeoverUiState('paused', true), {
    frameState: 'Human',
    pillText: '○ YOU · 已冻结',
    pillState: 'human',
    canTakeover: false,
    canHandoff: true,
  });
  for (const inactive of ['not_installed', 'stopped', 'suspended', 'starting', 'error'] as const) {
    const ui = computeVmTakeoverUiState(inactive, false);
    assert.equal(ui.canTakeover, false);
    assert.equal(ui.canHandoff, false);
  }

  // 2. VmManager takeover/handoff lifecycle, vm.set_human_control RPC, RW baseline snapshot & focus return
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  assert.match(vmMgrSrc, /private vmHumanTakeover = false;/);
  assert.match(vmMgrSrc, /private vmTakeoverOpBusy = false;/);
  assert.match(vmMgrSrc, /sendVmRpc\('vm\.set_human_control',\s*\{\s*active\s*\}/);
  assert.match(vmMgrSrc, /async takeoverVm\(\)/);
  assert.match(vmMgrSrc, /async handoffVm\(\)/);
  assert.match(vmMgrSrc, /workspaceCoordinator\.createSnapshot\(g\.id,\s*'接管基线'/);
  assert.match(vmMgrSrc, /this\.folderRadar\.refreshNowAsync\(\)/);
  assert.match(vmMgrSrc, /this\.onRequestRestoreHostFocus\?\.\(\)/);
  assert.match(vmMgrSrc, /case 'takeover':/);
  assert.match(vmMgrSrc, /case 'handoff':/);

  // 3. SeatManager whitelists takeover/handoff, protects lastHostFrontPid during VM takeover, keeps 0 MCP exposure
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  assert.match(seatMgrSrc, /'takeover'/);
  assert.match(seatMgrSrc, /'handoff'/);
  assert.match(seatMgrSrc, /if \(this\.vmDisplay\?\.humanTakeover\) return true;/);
  assert.match(seatMgrSrc, /async restoreHostFocusIfIdle\(\):\s*Promise<void>/);

  // 4. Glass UI exposes #btn-vm-takeover & #btn-vm-handoff unified with Web tab border states
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  assert.match(glassHtml, /id="btn-vm-takeover"/);
  assert.match(glassHtml, /id="btn-vm-handoff"/);
  assert.match(glassJs, /vmAction\('takeover'\)/);
  assert.match(glassJs, /vmAction\('handoff'\)/);
  assert.match(glassJs, /document\.body\.dataset\.state = isHuman \? 'Human'/);
  assert.ok(!/innerHTML/i.test(glassJs));
});

test('Lossless sparse VM disk expansion enforces grow-only APFS ftruncate, recovery relocation, 0600 atomic config, state.vzsave/symlink rejection, and UI/mutex guards (#171/#176)', () => {
  const GIB = 1024 ** 3;
  assert.equal(
    GUEST_APFS_RESIZE_COMMAND,
    "sudo diskutil apfs resizeContainer $(diskutil info / | awk '/APFS Physical Store/{print $NF}') 0\ndf -h /",
  );
  assert.deepEqual(computeDiskExpandOptions(40), [48, 64, 80, 96, 128, 192, 256, 384, 512]);
  assert.deepEqual(computeDiskExpandOptions(511), [512]);
  assert.deepEqual(computeDiskExpandOptions(512), []);

  // Availability gating for canExpandDisk & canRelocateRecovery
  const availStoppedReloc = computeVmActionAvailability({
    state: 'stopped',
    hasSavedState: false,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: true,
    currentDiskGb: 40,
    needsRecoveryRelocation: true,
  });
  assert.equal(availStoppedReloc.canExpandDisk, true);
  assert.equal(availStoppedReloc.canRelocateRecovery, true);
  assert.equal(
    computeVmActionAvailability({
      state: 'stopped',
      hasSavedState: false,
      vmHostBinaryReady: true,
      virtualizationSupported: true,
      hasInstalledImage: true,
      currentDiskGb: 40,
      needsRecoveryRelocation: false,
    }).canRelocateRecovery,
    false,
  );
  assert.equal(
    computeVmActionAvailability({
      state: 'stopped',
      hasSavedState: false,
      vmHostBinaryReady: true,
      virtualizationSupported: true,
      hasInstalledImage: true,
      currentDiskGb: 512,
    }).canExpandDisk,
    false,
    'Already at 512 GB max must disable expand',
  );
  const availWithSave = computeVmActionAvailability({
    state: 'stopped',
    hasSavedState: true,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: true,
    currentDiskGb: 40,
    needsRecoveryRelocation: true,
  });
  assert.equal(availWithSave.canExpandDisk, false, 'Present state.vzsave must disable expand');
  assert.equal(availWithSave.canRelocateRecovery, false, 'Present state.vzsave must disable recovery relocation');
  const availRunning = computeVmActionAvailability({
    state: 'running',
    hasSavedState: false,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: true,
    currentDiskGb: 40,
    needsRecoveryRelocation: true,
  });
  assert.equal(availRunning.canExpandDisk, false);
  assert.equal(availRunning.canRelocateRecovery, false);

  // Real sparse APFS disk expansion in isolated os.tmpdir()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vm-expand-test-'));
  fs.chmodSync(tmpDir, 0o700);
  try {
    const diskPath = path.join(tmpDir, 'disk.img');
    const auxPath = path.join(tmpDir, 'AuxiliaryStorage.img');
    const cfgPath = path.join(tmpDir, 'vm-config.json');

    // Create 40 GiB sparse file (0 physical blocks allocated on APFS!)
    const initFd = fs.openSync(diskPath, 'w', 0o600);
    try {
      fs.ftruncateSync(initFd, 40 * GIB);
    } finally {
      fs.closeSync(initFd);
    }
    fs.writeFileSync(auxPath, Buffer.alloc(1024), { mode: 0o600 });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        vmId: 'default-macos',
        name: 'BatonPass Isolated macOS',
        cpuCount: 4,
        memoryBytes: 6 * GIB,
        diskSizeBytes: 40 * GIB,
        macosVersion: '26.6.2',
        installedAt: 1700000000000,
      }),
      { mode: 0o600 },
    );

    const blocksBefore = fs.lstatSync(diskPath).blocks;
    const res = expandVmSparseDiskOnDisk(tmpDir, 64);
    assert.deepEqual(res, {
      previousBytes: 40 * GIB,
      newBytes: 64 * GIB,
      previousGb: 40,
      newGb: 64,
      recoveryRelocated: false,
      freedGapBytes: 0,
    });

    const diskAfter = fs.lstatSync(diskPath);
    assert.equal(diskAfter.size, 64 * GIB, 'Logical sparse disk size must be exactly 64 GiB');
    assert.equal(diskAfter.blocks, blocksBefore, 'APFS sparse ftruncate must allocate ZERO extra physical blocks');

    const cfgAfterSt = fs.lstatSync(cfgPath);
    assert.equal(cfgAfterSt.mode & 0o777, 0o600, 'Updated vm-config.json must stay 0600');
    const cfgAfter = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    assert.equal(cfgAfter.diskSizeBytes, 64 * GIB);
    assert.equal(cfgAfter.cpuCount, 4);
    assert.equal(cfgAfter.memoryBytes, 6 * GIB);
    assert.equal(cfgAfter.macosVersion, '26.6.2');

    // Grow-only & range enforcement: reject shrink, same-size, float, NaN, > 512
    assert.throws(() => expandVmSparseDiskOnDisk(tmpDir, 48), /无损扩容|严格大于/);
    assert.throws(() => expandVmSparseDiskOnDisk(tmpDir, 64), /无损扩容|严格大于/);
    assert.throws(() => expandVmSparseDiskOnDisk(tmpDir, 80.5), /正整数/);
    assert.throws(() => expandVmSparseDiskOnDisk(tmpDir, Number.NaN), /正整数/);
    assert.throws(() => expandVmSparseDiskOnDisk(tmpDir, 513), /512/);

    // Reject when state.vzsave exists (even tiny file)
    const savePath = path.join(tmpDir, 'state.vzsave');
    fs.writeFileSync(savePath, Buffer.alloc(16), { mode: 0o600 });
    assert.throws(() => expandVmSparseDiskOnDisk(tmpDir, 80), /state\.vzsave/);
    assert.equal(fs.lstatSync(diskPath).size, 64 * GIB, 'Refused expand must leave disk.img untouched');
    fs.unlinkSync(savePath);

    // Reject symlinked disk.img
    const symDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vm-expand-sym-'));
    try {
      fs.symlinkSync(diskPath, path.join(symDir, 'disk.img'));
      fs.writeFileSync(path.join(symDir, 'AuxiliaryStorage.img'), Buffer.alloc(512), { mode: 0o600 });
      fs.copyFileSync(cfgPath, path.join(symDir, 'vm-config.json'));
      assert.throws(() => expandVmSparseDiskOnDisk(symDir, 80), /symlink|regular/i);
    } finally {
      fs.rmSync(symDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Main-process IPC mutex, auto APFS backup snapshot, hardcoded clipboard copy & zero-innerHTML UI
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  assert.match(vmMgrSrc, /case 'vm\.expand_disk':/);
  assert.match(vmMgrSrc, /case 'vm\.relocate_recovery':/);
  assert.match(vmMgrSrc, /case 'vm\.copy_disk_resize_cmd':/);
  assert.match(vmMgrSrc, /扩容前备份/);
  assert.match(vmMgrSrc, /恢复分区迁移前备份/);
  assert.match(vmMgrSrc, /expandVmSparseDiskOnDisk\(vmDir,\s*rawTarget\)/);
  assert.match(vmMgrSrc, /allowRelocateOnly:\s*true/);
  assert.match(vmMgrSrc, /clipboard\.writeText\(GUEST_APFS_RESIZE_COMMAND\)/);
  assert.ok(
    (vmMgrSrc.match(/if \(this\.vmSnapshotBusy\)/g) ?? []).length >= 9,
    'vmSnapshotBusy must mutually exclude vm.expand_disk and vm.relocate_recovery alongside all snapshot/lifecycle/config entries',
  );

  const studioHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.html'), 'utf8');
  const studioJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.js'), 'utf8');
  const studioPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'vm-studio-preload.cts'),
    'utf8',
  );
  assert.match(studioHtml, /id="vm-disk-expand-box"/);
  assert.match(studioHtml, /id="relocate-recovery-banner"/);
  assert.match(studioHtml, /id="btn-relocate-recovery"/);
  assert.match(studioHtml, /id="btn-expand-disk"/);
  assert.match(studioHtml, /id="expand-guide-box"/);
  assert.match(studioHtml, /id="btn-copy-resize-cmd"/);
  assert.match(studioPreload, /action:\s*'vm\.expand_disk'/);
  assert.match(studioPreload, /action:\s*'vm\.relocate_recovery'/);
  assert.match(studioPreload, /action:\s*'vm\.copy_disk_resize_cmd'/);
  assert.match(studioJs, /relocateVmRecovery/);
  assert.match(studioJs, /expandGuideCmd\.textContent/);
  assert.ok(!/innerHTML/i.test(studioJs));

  // BatonPass Inbox must live strictly outside Library/Application Support/BatonPass so Swift HostFolderPolicy accepts it
  assert.match(vmMgrSrc, /resolveMembraneInboxDir\(DEFAULT_VM_ID\)/);
  assert.match(vmMgrSrc, /ensureMembraneInboxDir\(this\.getMembraneInboxDir\(\)\)/);
  assert.ok(
    !/return path\.join\(this\.getVmDir\(\),\s*'membrane-inbox'\)/.test(vmMgrSrc),
    'membrane-inbox must never be placed inside Library/Application Support/BatonPass (rejected by HostFolderPolicy)',
  );
});

test('Wave 3.5 boot --folders-json builder, slimmed 4-button macOS toolbar, and native ⋯ secondary menu (#249)', () => {
  // 1. buildInitialVmFolders merges enabled user shares + RW BatonPass Inbox without duplicating mountName
  const merged = buildInitialVmFolders(
    [{ mountName: 'Project', hostPath: '/tmp/project', readOnly: true }],
    '/tmp/caches/membrane-inbox/default-macos',
  );
  assert.deepEqual(merged, [
    { mountName: 'Project', hostPath: '/tmp/project', readOnly: true },
    { mountName: 'BatonPass Inbox', hostPath: '/tmp/caches/membrane-inbox/default-macos', readOnly: false },
  ]);

  const deduped = buildInitialVmFolders(
    [{ mountName: 'batonpass inbox', hostPath: '/tmp/custom-inbox', readOnly: false }],
    '/tmp/caches/membrane-inbox/default-macos',
  );
  assert.equal(deduped.length, 1, 'Case-insensitive duplicate BatonPass Inbox must not be appended twice');

  const noInbox = buildInitialVmFolders([], null);
  assert.deepEqual(noInbox, []);

  // 2. buildVmMoreMenuItems builds all 3 grouped sections with accurate state gating
  const runningMenu = buildVmMoreMenuItems({
    state: 'running',
    docked: true,
    guestConnected: true,
    guestPermsReady: true,
    spatialTool: 'denyFence',
    spatialFenceCount: 2,
    spatialDirectiveCount: 1,
    membraneDropCount: 3,
    activeFolderCount: 2,
    folderChangedCount: 4,
  });
  const headers = runningMenu.filter((i) => i.type === 'header').map((i) => i.label);
  assert.deepEqual(headers, ['时间轴与示范', '空间电子围栏', '文件与剪贴板', '虚拟机控制']);
  const byAction = (act: string) =>
    runningMenu.find((i) => (i.type === 'normal' || i.type === 'checkbox') && i.action === act);

  const allowItem = byAction('spatial_tool_allow');
  const denyItem = byAction('spatial_tool_deny');
  const clearItem = byAction('spatial_clear');
  const dropItem = byAction('membrane_drop_picker');
  const clipItem = byAction('send_clipboard');
  const handoffItem = byAction('open_handoff');
  const pauseItem = byAction('pause_vm');
  const detachItem = byAction('detach_vm');

  assert.ok(allowItem && allowItem.type === 'checkbox' && allowItem.enabled && !allowItem.checked);
  assert.ok(denyItem && denyItem.type === 'checkbox' && denyItem.enabled && denyItem.checked);
  assert.ok(clearItem && clearItem.type === 'normal' && clearItem.enabled && clearItem.label.includes('(3)'));
  assert.ok(dropItem && dropItem.type === 'normal' && dropItem.enabled && dropItem.label.includes('3'));
  assert.ok(clipItem && clipItem.type === 'normal' && clipItem.enabled);
  assert.ok(handoffItem && handoffItem.type === 'normal' && handoffItem.enabled && handoffItem.label.includes('(4)'));
  assert.ok(pauseItem && pauseItem.type === 'normal' && pauseItem.enabled);
  assert.ok(detachItem && detachItem.type === 'normal' && detachItem.enabled);
  assert.equal(byAction('resume_vm'), undefined);
  assert.equal(byAction('redock_vm'), undefined);

  // Paused + detached + guest disconnected + zero changes/fences
  const pausedMenu = buildVmMoreMenuItems({
    state: 'paused',
    docked: false,
    guestConnected: false,
    guestPermsReady: false,
    spatialTool: 'none',
    spatialFenceCount: 0,
    spatialDirectiveCount: 0,
    membraneDropCount: 0,
    activeFolderCount: 0,
    folderChangedCount: 0,
  });
  const pausedAction = (act: string) =>
    pausedMenu.find((i) => (i.type === 'normal' || i.type === 'checkbox') && i.action === act);
  assert.equal(pausedAction('spatial_tool_allow')?.enabled, false);
  assert.equal(pausedAction('spatial_clear')?.enabled, false);
  assert.equal(pausedAction('send_clipboard')?.enabled, false);
  assert.equal(pausedAction('open_handoff')?.enabled, false);
  assert.equal(pausedAction('resume_vm')?.enabled, true);
  assert.equal(pausedAction('redock_vm')?.enabled, true);

  // 3. Slimmed macOS toolbar contains strictly the 5 core action buttons (zero secondary button clutter, Stage 5B-UX #315)
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const actionsMatch = /<div class="macos-tb-actions">([\s\S]*?)<\/div>/.exec(glassHtml);
  assert.ok(actionsMatch, 'glass.html must contain .macos-tb-actions');
  const buttonIds = [...actionsMatch![1]!.matchAll(/<button[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    buttonIds,
    ['btn-macos-process-tree', 'btn-macos-spatial-steer', 'btn-macos-more', 'btn-vm-takeover', 'btn-vm-handoff'],
    'Slimmed macOS toolbar right-side actions must contain ONLY the 5 core buttons',
  );

  // 4. Trusted IPC sender guard & index wiring for open_vm_more_menu (0 MCP exposure)
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  const indexSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'index.ts'), 'utf8');
  assert.match(seatMgrSrc, /if \(action === 'open_vm_more_menu'\)/);
  assert.match(seatMgrSrc, /if \(this\.activeSurface !== 'macos'\) return;/);
  assert.match(indexSrc, /onOpenVmMoreMenu:\s*\(win,\s*anchor\)\s*=>\s*vmManager\?\.popupVmMoreMenu\(win,\s*anchor\)/);
});

test('Wave 4 Timeline modal-panel, protocol-scheme whitelist, ⋯ menu group, 4-button topbar + rewind pill, and APFS protectedSnapshotIds rewind preserving .git/ (#271)', async () => {
  // 1. protocol-scheme.ts registers /timeline.html, /timeline.css, /timeline.js
  const schemeSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'protocol-scheme.ts'), 'utf8');
  assert.match(schemeSrc, /'\/timeline\.html':\s*'text\/html; charset=utf-8'/);
  assert.match(schemeSrc, /'\/timeline\.css':\s*'text\/css; charset=utf-8'/);
  assert.match(schemeSrc, /'\/timeline\.js':\s*'text\/javascript; charset=utf-8'/);

  // 2. isTimelineSenderAllowed enforces exact webContents id, mainFrame, and batonpass://ui/timeline.html
  assert.equal(
    isTimelineSenderAllowed({
      senderId: 42,
      expectedSenderId: 42,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/timeline.html',
    }),
    true,
  );
  assert.equal(
    isTimelineSenderAllowed({
      senderId: 99,
      expectedSenderId: 42,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/timeline.html',
    }),
    false,
  );
  assert.equal(
    isTimelineSenderAllowed({
      senderId: 42,
      expectedSenderId: 42,
      isMainFrame: false,
      frameUrl: 'batonpass://ui/timeline.html',
    }),
    false,
  );
  assert.equal(
    isTimelineSenderAllowed({
      senderId: 42,
      expectedSenderId: 42,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/vm-studio.html',
    }),
    false,
  );

  // 3. buildVmMoreMenuItems exposes 时间轴与示范 group with accurate counts, recording checkbox & pendingRewind label
  const activeMenu = buildVmMoreMenuItems({
    state: 'running',
    docked: true,
    guestConnected: true,
    guestPermsReady: true,
    spatialTool: 'none',
    spatialFenceCount: 0,
    spatialDirectiveCount: 0,
    membraneDropCount: 0,
    activeFolderCount: 1,
    folderChangedCount: 0,
    timelineStepCount: 14,
    timelineCheckpointCount: 3,
    trajectoryRecordingEnabled: true,
    hasPendingRewind: false,
  });
  const findAct = (menu: ReturnType<typeof buildVmMoreMenuItems>, act: string) =>
    menu.find((i) => (i.type === 'normal' || i.type === 'checkbox') && i.action === act);

  const openTl = findAct(activeMenu, 'open_timeline');
  const cpItem = findAct(activeMenu, 'create_checkpoint');
  const recItem = findAct(activeMenu, 'toggle_trajectory_recording');
  const expItem = findAct(activeMenu, 'export_trajectory_jsonl');
  assert.ok(openTl && openTl.type === 'normal' && openTl.enabled && openTl.label.includes('14 步 · 3 检查点'));
  assert.ok(cpItem && cpItem.type === 'normal' && cpItem.enabled);
  assert.ok(recItem && recItem.type === 'checkbox' && recItem.enabled && recItem.checked === true);
  assert.ok(expItem && expItem.type === 'normal' && expItem.enabled);

  const pendingRewindMenu = buildVmMoreMenuItems({
    state: 'stopped',
    docked: true,
    guestConnected: false,
    guestPermsReady: false,
    spatialTool: 'none',
    spatialFenceCount: 0,
    spatialDirectiveCount: 0,
    membraneDropCount: 0,
    activeFolderCount: 0,
    folderChangedCount: 0,
    timelineStepCount: 0,
    timelineCheckpointCount: 0,
    trajectoryRecordingEnabled: false,
    hasPendingRewind: true,
  });
  const openTlRewind = findAct(pendingRewindMenu, 'open_timeline');
  const cpStopped = findAct(pendingRewindMenu, 'create_checkpoint');
  const recOff = findAct(pendingRewindMenu, 'toggle_trajectory_recording');
  const expEmpty = findAct(pendingRewindMenu, 'export_trajectory_jsonl');
  assert.ok(openTlRewind && openTlRewind.type === 'normal' && openTlRewind.label.includes('待确认'));
  assert.equal(cpStopped?.enabled, false);
  assert.ok(recOff && recOff.type === 'checkbox' && recOff.checked === false);
  assert.equal(expEmpty?.enabled, false);

  // 4. Glass UI keeps 4-button topbar invariant & adds conditional purple rewind pill; Timeline UI enforces CSP + zero innerHTML/window.blur
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const tlHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.html'), 'utf8');
  const tlJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.js'), 'utf8');
  const tlPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'timeline-preload.cts'),
    'utf8',
  );
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');

  assert.match(glassHtml, /id="btn-macos-rewind-pill"/);
  assert.match(glassJs, /vmAction\('open_timeline'\)/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(tlJs));
  assert.match(tlHtml, /Content-Security-Policy/);
  assert.match(tlHtml, /default-src 'none'/);
  assert.match(tlJs, /SAFE_BASE64_RE/);
  assert.match(tlPreload, /batonpass:timeline:invoke/);
  assert.match(vmMgrSrc, /preloadPath\('timeline-preload\.cjs'\)/);
  assert.match(vmMgrSrc, /win\.setAlwaysOnTop\(true,\s*'modal-panel'\)/);
  assert.match(vmMgrSrc, /isTimelineSenderAllowed/);
  assert.match(vmMgrSrc, /listActiveCheckpointSnapshotIdsByGrant/);
  assert.match(vmMgrSrc, /want:\s*\['screenshot',\s*'focused'\]/);
  assert.match(vmMgrSrc, /shouldRedactCheckpointThumbnail/);
  assert.match(vmMgrSrc, /setRewindInProgress\(true\)/);
  assert.match(vmMgrSrc, /setRewindInProgress\(false\)/);
  assert.match(vmMgrSrc, /!existing\.isFile\(\)/);
  assert.match(vmMgrSrc, /preRenameErr/);
  assert.match(vmMgrSrc, /guest\.drain_trajectory/);
  assert.match(vmMgrSrc, /guest\.set_trajectory_recording/);
  assert.match(vmMgrSrc, /0o600/);

  // 5. Real APFS TimeMachine + TrajectoryStore rewind test: >5 checkpoints protected from N=5 pruning, .git/ untouched!
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-w4-rewind-'));
  fs.chmodSync(tmpRoot, 0o700);
  let tmToDispose: ApfsFolderTimeMachine | null = null;
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const workDir = path.join(fakeHome, 'Projects', 'demo-app');
    const snapsDir = path.join(tmpRoot, 'snaps');
    fs.mkdirSync(path.join(workDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(path.join(workDir, 'notes.txt'), 'v0-initial', 'utf8');

    const grant = {
      id: 'grant_w4_1',
      hostPath: workDir,
      mountName: 'demo-app',
      mode: 'rw' as const,
      enabled: true,
      addedAt: Date.now(),
    };
    const tm = new ApfsFolderTimeMachine({
      snapshotsDir: snapsDir,
      maxSnapshotsPerGrant: 5,
      homeDir: fakeHome,
    });
    tmToDispose = tm;
    const store = new TrajectoryStore();

    // Create 7 checkpoints (> N=5 default prune limit!) protecting all active timeline snapshots
    const checkpoints = [];
    for (let i = 1; i <= 7; i += 1) {
      fs.writeFileSync(path.join(workDir, 'notes.txt'), `version-${i}`, 'utf8');
      if (i === 5) {
        fs.writeFileSync(path.join(workDir, 'extra-after-cp1.txt'), 'created-later', 'utf8');
      }
      const protectedIds = store.listActiveSnapshotIdsByGrant().get(grant.id) ?? [];
      const snap = await tm.createSnapshot(grant, `cp-${i}`, { protectedSnapshotIds: protectedIds });
      const cp = store.recordCheckpoint({
        label: `Checkpoint ${i}`,
        trigger: i === 1 ? 'baseline' : 'manual',
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
            snapshotId: snap.snapshotId,
            fileCount: snap.fileCount,
            method: snap.method,
          },
        ],
        recordAsStep: true,
      });
      checkpoints.push(cp);
    }

    // All 7 active checkpoint snapshots MUST survive N=5 pruning!
    const onDiskBeforeRewind = new Set(tm.listSnapshots(grant.id).map((s) => s.snapshotId));
    for (const cp of checkpoints) {
      const snapId = cp.sharedFolderSnapshots[0]!.snapshotId;
      assert.ok(onDiskBeforeRewind.has(snapId), `Active timeline snapshot ${snapId} must not be pruned by N=5`);
    }

    // Mutate .git/HEAD after cp1 to prove rewind NEVER touches .git/
    fs.writeFileSync(path.join(workDir, '.git', 'HEAD'), 'ref: refs/heads/feature-keep-me\n', 'utf8');

    // Rewind back to Checkpoint #1 while protecting all active timeline snapshots
    const cp1 = checkpoints[0]!;
    const cp1SnapId = cp1.sharedFolderSnapshots[0]!.snapshotId;
    const allProtected = store.listActiveSnapshotIdsByGrant().get(grant.id) ?? [];
    await tm.restoreSnapshot(grant, cp1SnapId, { protectedSnapshotIds: allProtected });

    assert.equal(fs.readFileSync(path.join(workDir, 'notes.txt'), 'utf8'), 'version-1');
    assert.equal(fs.existsSync(path.join(workDir, 'extra-after-cp1.txt')), false);
    assert.equal(
      fs.readFileSync(path.join(workDir, '.git', 'HEAD'), 'utf8'),
      'ref: refs/heads/feature-keep-me\n',
      'Rewind MUST preserve .git/ untouched',
    );
    // Sibling checkpoints #1..#7 MUST still survive restoreSnapshot's internal pre-restore snapshot creation!
    const onDiskAfterRewind = new Set(tm.listSnapshots(grant.id).map((s) => s.snapshotId));
    for (const cp of checkpoints) {
      const snapId = cp.sharedFolderSnapshots[0]!.snapshotId;
      assert.ok(
        onDiskAfterRewind.has(snapId),
        `Sibling timeline snapshot ${snapId} must survive restoreSnapshot pruning`,
      );
    }
  } finally {
    tmToDispose?.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Content-dirty file-change-driven auto-checkpointing filters OS/editor noise, formats labels, and prevents rewind FSEvent loops', () => {
  // 1. OS/editor noise filter rejects .DS_Store, .git/*, Office/LibreOffice/Vim/Emacs locks, and atomic temp files
  for (const noisy of [
    '',
    '.DS_Store',
    'subdir/.DS_Store',
    '.git/HEAD',
    'repo/.git/index.lock',
    '._report.docx',
    '~$Budget.xlsx',
    '.~lock.slides.odp#',
    'main.ts.swp',
    '.#notes.md',
    '#autosave#',
    'notes.md~',
    'draft.tmp',
    'download.crdownload',
    'save.sb-12ab34cd',
  ]) {
    assert.equal(isNoisyAutoCheckpointPath(noisy), true, `Expected noisy path filtered: ${noisy}`);
  }
  for (const meaningful of [
    'summary.md',
    'src/app.ts',
    'docs/Q4 预算.xlsx',
    'nested/data/wrong_draft.json',
  ]) {
    assert.equal(
      isNoisyAutoCheckpointPath(meaningful),
      false,
      `Expected meaningful path accepted: ${meaningful}`,
    );
  }

  // 2. Meaningful diff filter & label formatter produce host-path-free summaries
  const noisyOnly = filterMeaningfulFolderDiff({
    added: ['.DS_Store', '~$draft.docx'],
    modified: ['.git/index', 'notes.md.swp'],
    deleted: ['tmp.part'],
    skippedGit: true,
  });
  assert.equal(countFolderDiffEntries(noisyOnly), 0);

  const singleAdd = filterMeaningfulFolderDiff({
    added: ['docs/summary.md', '.DS_Store'],
    modified: [],
    deleted: [],
    skippedGit: true,
  });
  assert.equal(
    formatFileChangeCheckpointLabel([{ mountName: 'shared_files', diff: singleAdd }]),
    '文件变化：summary.md (+1)',
  );

  const singleDel = filterMeaningfulFolderDiff({
    added: [],
    modified: [],
    deleted: ['wrong_draft.json'],
    skippedGit: true,
  });
  assert.equal(
    formatFileChangeCheckpointLabel([{ mountName: 'shared_files', diff: singleDel }]),
    '文件变化：删除 wrong_draft.json (-1)',
  );

  const multiEdit = filterMeaningfulFolderDiff({
    added: ['new.py'],
    modified: ['a.ts', 'b.ts'],
    deleted: ['old.json', '.DS_Store'],
    skippedGit: true,
  });
  assert.equal(
    formatFileChangeCheckpointLabel([{ mountName: 'shared_files', diff: multiEdit }], '人类交还'),
    '人类交还：new.py 等 4 处 (+1 ~2 -1)',
  );

  // 3. Structural invariants in VmManager & Timeline UI: content-dirty FSEvents + rewind loop suppression + file_change label
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const timelineJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.js'), 'utf8');
  assert.match(vmMgrSrc, /AUTO_FILE_CHECKPOINT_DEBOUNCE_MS\s*=\s*3_000/);
  assert.match(vmMgrSrc, /REWIND_FSEVENT_SUPPRESS_MS\s*=\s*2_500/);
  assert.match(vmMgrSrc, /lastCheckpointSnapshotByGrant/);
  assert.match(vmMgrSrc, /captureContentDirtyCheckpointIfNeeded\('file_change'\)/);
  assert.match(vmMgrSrc, /captureContentDirtyCheckpointIfNeeded\('handoff'\)/);
  assert.match(vmMgrSrc, /suppressAutoFileCheckpointUntil/);
  assert.doesNotMatch(vmMgrSrc, /captureTimelineCheckpoint\('agent_milestone'/);
  assert.match(timelineJs, /file_change:\s*'📁 文件变化'/);
});

test('P0-2 / P0-3 / P0-5 / §1.4: WorkspaceCoordinator multi-folder compensation, persistent recovery_required lock across restart, skipped_only honesty, 4-state recording menu, and VmManager/Timeline/Glass invariants (#286)', async () => {
  // 1. Real-disk WorkspaceCoordinator integration: multi-folder A succeeds + B fails -> reverse rollback A -> compensation failure locks recovery_required across restart
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-p0-workspace-coord-'));
  fs.chmodSync(tmpRoot, 0o700);
  let tmToDispose: ApfsFolderTimeMachine | null = null;
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const dirA = path.join(fakeHome, 'Work', 'repo-a');
    const dirB = path.join(fakeHome, 'Work', 'repo-b');
    const snapsDir = path.join(tmpRoot, 'snaps');
    const journalPath = path.join(tmpRoot, 'state', 'restore-journal.json');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'a.txt'), 'a-v1', 'utf8');
    fs.writeFileSync(path.join(dirB, 'b.txt'), 'b-v1', 'utf8');

    const grants = new Map([
      [
        'grant-a',
        {
          id: 'grant-a',
          hostPath: dirA,
          mountName: 'repo-a',
          mode: 'rw' as 'ro' | 'rw',
          enabled: true,
          addedAt: Date.now(),
        },
      ],
      [
        'grant-b',
        {
          id: 'grant-b',
          hostPath: dirB,
          mountName: 'repo-b',
          mode: 'rw' as 'ro' | 'rw',
          enabled: true,
          addedAt: Date.now(),
        },
      ],
    ]);

    const tm = new ApfsFolderTimeMachine({
      snapshotsDir: snapsDir,
      maxSnapshotsPerGrant: 5,
      homeDir: fakeHome,
    });
    tmToDispose = tm;

    let failCompensateA = false;
    const recoveryChanges: boolean[] = [];
    const coord = new WorkspaceCoordinator({
      timeMachine: tm,
      resolveGrant: (id) => grants.get(id),
      journalPath,
      onRecoveryStateChanged: (req) => recoveryChanges.push(req),
      onBeforeCompensateTarget: (grantId) => {
        if (failCompensateA && grantId === 'grant-a') {
          throw new Error('Injected compensation I/O failure on repo-a');
        }
      },
    });

    const snapA1 = await coord.createSnapshot('grant-a', 'v1-a');
    const snapB1 = await coord.createSnapshot('grant-b', 'v1-b');

    // Mutate both A and B to v2
    fs.writeFileSync(path.join(dirA, 'a.txt'), 'a-v2-current', 'utf8');
    fs.writeFileSync(path.join(dirB, 'b.txt'), 'b-v2-current', 'utf8');

    // 1a. Multi-folder partial failure: A restores to v1, B fails -> reverse compensation rolls A back to v2!
    const rolledBack = await coord.executeRestore({
      kind: 'timeline_rewind',
      checkpointId: 'cp_v1',
      targets: [
        { grantId: 'grant-a', snapshotId: snapA1.snapshotId, mountName: 'repo-a' },
        { grantId: 'grant-b', snapshotId: snapB1.snapshotId, mountName: 'repo-b' },
      ],
      ineligiblePolicy: 'skip_ineligible',
      beforeMutateTargetHook: (grantId) => {
        if (grantId === 'grant-b') {
          throw new RestoreError('RESTORE_IO_ERROR', 'Injected failure on repo-b', {
            hasMutatedDisk: false,
          });
        }
      },
    });
    assert.equal(rolledBack.ok, false);
    assert.equal(rolledBack.status, 'rolled_back');
    assert.equal(rolledBack.recoveryRequired, false);
    assert.ok(rolledBack.compensatedGrantIds.includes('grant-a'));
    assert.equal(
      rolledBack.compensatedGrantIds.at(-1),
      'grant-a',
      'Reverse compensation must finish with grant-a in reverse order',
    );
    assert.equal(
      fs.readFileSync(path.join(dirA, 'a.txt'), 'utf8'),
      'a-v2-current',
      'Folder A MUST be rolled back cleanly to v2 when Folder B fails',
    );
    assert.equal(fs.readFileSync(path.join(dirB, 'b.txt'), 'utf8'), 'b-v2-current');

    // 1b. All targets skipped (disabled + RO) -> status === 'skipped_only', ok === false (NEVER false success!)
    grants.get('grant-a')!.enabled = false;
    grants.get('grant-b')!.mode = 'ro';
    const skippedOnly = await coord.executeRestore({
      kind: 'timeline_rewind',
      checkpointId: 'cp_v1',
      targets: [
        { grantId: 'grant-a', snapshotId: snapA1.snapshotId, mountName: 'repo-a' },
        { grantId: 'grant-b', snapshotId: snapB1.snapshotId, mountName: 'repo-b' },
      ],
      ineligiblePolicy: 'skip_ineligible',
    });
    assert.equal(skippedOnly.ok, false);
    assert.equal(skippedOnly.status, 'skipped_only');
    assert.equal(skippedOnly.restoredTargets.length, 0);
    assert.equal(skippedOnly.skippedTargets.length, 2);

    // Re-enable grants for compensation-failure test
    grants.get('grant-a')!.enabled = true;
    grants.get('grant-b')!.mode = 'rw';

    // 1c. Compensation failure -> enters persistent recovery_required in 0o600 journal, survives restart until explicit acknowledgeRecovery()
    failCompensateA = true;
    const compFailed = await coord.executeRestore({
      kind: 'timeline_rewind',
      checkpointId: 'cp_v1',
      targets: [
        { grantId: 'grant-a', snapshotId: snapA1.snapshotId, mountName: 'repo-a' },
        { grantId: 'grant-b', snapshotId: snapB1.snapshotId, mountName: 'repo-b' },
      ],
      ineligiblePolicy: 'skip_ineligible',
      beforeMutateTargetHook: (grantId) => {
        if (grantId === 'grant-b') {
          throw new Error('Injected failure on repo-b (triggering broken compensation)');
        }
      },
    });
    assert.equal(compFailed.ok, false);
    assert.equal(compFailed.status, 'recovery_required');
    assert.equal(compFailed.recoveryRequired, true);
    assert.equal(coord.isRecoveryRequired(), true);
    assert.equal(recoveryChanges.at(-1), true);
    assert.equal(fs.lstatSync(journalPath).mode & 0o777, 0o600);

    // Simulate process restart: new WorkspaceCoordinator reading the same journalPath MUST immediately lock recovery_required!
    const coordAfterRestart = new WorkspaceCoordinator({
      timeMachine: tm,
      resolveGrant: (id) => grants.get(id),
      journalPath,
    });
    assert.equal(
      coordAfterRestart.isRecoveryRequired(),
      true,
      'Startup with persisted recovery_required journal MUST stay locked',
    );
    await assert.rejects(
      () => coordAfterRestart.createSnapshot('grant-a', 'blocked-while-locked'),
      /recovery_required/i,
    );
    const blockedRestore = await coordAfterRestart.executeRestore({
      kind: 'single_folder',
      targets: [{ grantId: 'grant-a', snapshotId: snapA1.snapshotId }],
    });
    assert.equal(blockedRestore.ok, false);
    assert.equal(blockedRestore.status, 'recovery_required');

    // Explicit human recovery acknowledgment unlocks cleanly
    await coordAfterRestart.acknowledgeRecovery({ acknowledgedBy: 'human', reason: 'Verified files' });
    assert.equal(coordAfterRestart.isRecoveryRequired(), false);
  } finally {
    tmToDispose?.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 2. P0-5 ⋯ menu defaults to recording OFF and honestly displays pending_stop, unknown, and recoveryRequired
  const baseMenuCtx = {
    state: 'running' as const,
    docked: true,
    guestConnected: true,
    guestPermsReady: true,
    spatialTool: 'none' as const,
    spatialFenceCount: 0,
    spatialDirectiveCount: 0,
    membraneDropCount: 0,
    activeFolderCount: 1,
    folderChangedCount: 0,
  };
  const findItem = (items: ReturnType<typeof buildVmMoreMenuItems>, action: string) =>
    items.find((i) => (i.type === 'normal' || i.type === 'checkbox') && i.action === action);

  const defaultMenu = buildVmMoreMenuItems(baseMenuCtx);
  const defaultRec = findItem(defaultMenu, 'toggle_trajectory_recording');
  assert.ok(defaultRec && defaultRec.type === 'checkbox' && defaultRec.checked === false);
  assert.match(defaultRec.label, /录制操作轨迹/);

  const pendingStopMenu = buildVmMoreMenuItems({
    ...baseMenuCtx,
    trajectoryRecordingEnabled: false,
    trajectoryRecordingStatus: 'pending_stop',
  });
  const pendingStopRec = findItem(pendingStopMenu, 'toggle_trajectory_recording');
  assert.ok(
    pendingStopRec &&
      pendingStopRec.type === 'checkbox' &&
      pendingStopRec.checked === false &&
      pendingStopRec.enabled === false,
  );
  assert.match(pendingStopRec.label, /正在确认停止轨迹录制/);

  const unknownMenu = buildVmMoreMenuItems({
    ...baseMenuCtx,
    trajectoryRecordingEnabled: false,
    trajectoryRecordingStatus: 'unknown',
  });
  const unknownRec = findItem(unknownMenu, 'toggle_trajectory_recording');
  assert.ok(unknownRec && unknownRec.type === 'checkbox' && unknownRec.checked === false);
  assert.match(unknownRec.label, /宿主机已停收，Guest 未确认停录/);

  const recoveryMenu = buildVmMoreMenuItems({
    ...baseMenuCtx,
    recoveryRequired: true,
  });
  const recTimeline = findItem(recoveryMenu, 'open_timeline');
  const recCheckpoint = findItem(recoveryMenu, 'create_checkpoint');
  assert.ok(recTimeline && recTimeline.type === 'normal' && recTimeline.label.includes('需人工恢复核对'));
  assert.equal(recCheckpoint?.enabled, false, 'create_checkpoint must be disabled while recoveryRequired');

  // 3. Structural invariants across VmManager, Timeline UI, Glass UI, and SeatManager (0 MCP write exposure)
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const tlHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.html'), 'utf8');
  const tlJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.js'), 'utf8');
  const tlPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'timeline-preload.cts'),
    'utf8',
  );
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');

  assert.match(vmMgrSrc, /new WorkspaceCoordinator\(/);
  assert.match(vmMgrSrc, /this\.workspaceCoordinator\.executeRestore\(/);
  assert.match(vmMgrSrc, /this\.workspaceCoordinator\.acknowledgeRecovery\(/);
  assert.doesNotMatch(
    vmMgrSrc,
    /this\.timeMachine\.restoreSnapshot\(/,
    'VmManager must route ALL folder restores strictly through WorkspaceCoordinator.executeRestore',
  );
  assert.match(vmMgrSrc, /if \(!grant\.enabled\)/);
  assert.match(vmMgrSrc, /waitForInFlightGuestOps/);
  assert.match(vmMgrSrc, /AUTO_FILE_CHECKPOINT_MAX_WAIT_MS\s*=\s*15_000/);
  assert.match(vmMgrSrc, /schedulePostSuppressionRescan\(\)/);
  assert.match(vmMgrSrc, /captureHostTreeThumbnailAsync\(\)/);
  assert.match(vmMgrSrc, /captureHostTreeThumbnailWithDeps\(/);
  assert.match(vmMgrSrc, /getSeatInstanceId:\s*\(\)\s*=>/);
  assert.match(vmMgrSrc, /getWorkspaceRevision:\s*\(\)\s*=>/);
  assert.match(vmMgrSrc, /setTrajectoryRecordingStatus\('pending_stop'\)/);
  assert.match(vmMgrSrc, /case 'acknowledge_recovery':/);

  assert.match(tlHtml, /id="tl-recovery-banner"/);
  assert.match(tlHtml, /id="btn-ack-recovery"/);
  assert.match(tlHtml, /aria-pressed="false"[^>]*>⏸ 录制已关/);
  assert.match(tlJs, /宿主机已停收，Guest 未确认停录/);
  assert.match(tlJs, /acknowledgeRecovery/);
  assert.match(tlPreload, /action:\s*'acknowledge_recovery'/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(tlJs));
  assert.match(glassJs, /vm\.recoveryRequired/);
  assert.ok(
    !/WorkspaceCoordinator|acknowledgeWorkspaceRecovery|acknowledge_recovery|setRecoveryRequired/.test(
      seatMgrSrc,
    ),
    'SeatManager / MCP backend must have ZERO WorkspaceCoordinator or recovery-unlock exposure',
  );
});

test('Stage 5A (#299): decoupled non-blocking takeoverVm, async previewDiffAsync/refreshNowAsync wiring, timeMachine.dispose, and live timeline.js stale-selection guard', async () => {
  // 1. Decoupled takeoverVm: completes & releases vmTakeoverOpBusy immediately even while slow baseline snapshot is still pending
  let busy = false;
  const events: string[] = [];
  let releaseSlowBaseline!: () => void;
  let baselineStarted = false;
  let busyWhenBaselineStarted: boolean | null = null;
  const slowBaselinePromise = new Promise<void>((resolve) => {
    releaseSlowBaseline = resolve;
  });

  const takeoverStart = Date.now();
  const ok = await runDecoupledHumanTakeover({
    isBusy: () => busy,
    setBusy: (next) => {
      busy = next;
      events.push(next ? 'busy:on' : 'busy:off');
    },
    canTakeover: () => true,
    beginSyncState: () => events.push('beginSync'),
    clearSpatialTool: async () => {
      events.push('clearSpatial');
    },
    enableHumanControl: async () => {
      events.push('enableHumanControl');
    },
    triggerAsyncBaselines: async () => {
      baselineStarted = true;
      busyWhenBaselineStarted = busy;
      events.push('baseline:start');
      await slowBaselinePromise;
      events.push('baseline:done');
    },
  });
  const elapsedMs = Date.now() - takeoverStart;

  assert.equal(ok, true);
  assert.equal(busy, false, 'vmTakeoverOpBusy MUST be released immediately before slow baseline finishes');
  assert.equal(baselineStarted, true, 'Async baseline snapshot must be triggered after control handoff');
  assert.equal(busyWhenBaselineStarted, false, 'Baseline snapshot must start AFTER busy is released');
  assert.ok(elapsedMs < 200, `Takeover must not wait for unresolved baseline snapshot (took ${elapsedMs}ms)`);
  assert.deepEqual(events, [
    'busy:on',
    'beginSync',
    'clearSpatial',
    'enableHumanControl',
    'busy:off',
    'baseline:start',
  ]);
  releaseSlowBaseline();
  await new Promise((r) => setImmediate(r));
  assert.equal(events.at(-1), 'baseline:done');

  // Async baseline failure must be caught safely without rejecting takeover
  const baselineErrors: string[] = [];
  await runDecoupledHumanTakeover({
    isBusy: () => false,
    setBusy: () => {},
    canTakeover: () => true,
    beginSyncState: () => {},
    clearSpatialTool: async () => {},
    enableHumanControl: async () => {},
    triggerAsyncBaselines: async () => {
      throw new Error('simulated snapshot I/O error');
    },
    onAsyncBaselineError: (err) => {
      baselineErrors.push(err instanceof Error ? err.message : String(err));
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(baselineErrors, ['simulated snapshot I/O error']);

  // 2. inspectDirtySharedFoldersAsync reuses fresh radar cache when baseline matches, and calls non-blocking previewDiffAsync otherwise
  const asyncDiffCalls: Array<{ hostPath: string; snapshotPath: string }> = [];
  const grants = [
    {
      id: 'g-cached',
      hostPath: '/tmp/work-cached',
      mountName: 'work-cached',
      mode: 'rw' as const,
      enabled: true,
      addedAt: 1,
      lastSnapshotId: 'snap-c1',
    },
    {
      id: 'g-advanced',
      hostPath: '/tmp/work-adv',
      mountName: 'work-adv',
      mode: 'rw' as const,
      enabled: true,
      addedAt: 1,
      lastSnapshotId: 'snap-a1',
    },
    {
      id: 'g-stale-cache',
      hostPath: '/tmp/work-stale',
      mountName: 'work-stale',
      mode: 'rw' as const,
      enabled: true,
      addedAt: 1,
      lastSnapshotId: 'snap-s1',
    },
    {
      id: 'g-ro-ignored',
      hostPath: '/tmp/work-ro',
      mountName: 'work-ro',
      mode: 'ro' as const,
      enabled: true,
      addedAt: 1,
      lastSnapshotId: 'snap-r1',
    },
  ];
  const lastCpMap = new Map<string, string>([['g-advanced', 'snap-a2']]);
  const snapMetaByGrant: Record<string, Array<{ snapshotId: string; grantId: string; hostPath: string; snapshotPath: string; createdAt: number; fileCount: number; method: 'apfs_clonefile' }>> = {
    'g-cached': [{ snapshotId: 'snap-c1', grantId: 'g-cached', hostPath: '/tmp/work-cached', snapshotPath: '/tmp/snaps/c1', createdAt: 1, fileCount: 2, method: 'apfs_clonefile' }],
    'g-advanced': [{ snapshotId: 'snap-a2', grantId: 'g-advanced', hostPath: '/tmp/work-adv', snapshotPath: '/tmp/snaps/a2', createdAt: 2, fileCount: 3, method: 'apfs_clonefile' }],
    'g-stale-cache': [{ snapshotId: 'snap-s1', grantId: 'g-stale-cache', hostPath: '/tmp/work-stale', snapshotPath: '/tmp/snaps/s1', createdAt: 1, fileCount: 1, method: 'apfs_clonefile' }],
  };

  const dirtyRes = await inspectDirtySharedFoldersAsync({
    grants,
    lastCheckpointSnapshotByGrant: lastCpMap,
    listSnapshots: (grantId) => snapMetaByGrant[grantId] ?? [],
    getCachedDiff: (grantId) => {
      if (grantId === 'g-cached') {
        return { added: ['fresh-from-cache.ts', '.DS_Store'], modified: [], deleted: [], skippedGit: true };
      }
      if (grantId === 'g-stale-cache') {
        return { added: [], modified: [], deleted: [], skippedGit: true };
      }
      return null;
    },
    canUseCachedDiff: (grant) => grant.id === 'g-cached',
    previewDiffAsync: async (hostPath, snapshotPath) => {
      asyncDiffCalls.push({ hostPath, snapshotPath });
      if (hostPath === '/tmp/work-adv') {
        return { added: [], modified: ['src/index.ts', 'notes.md.swp'], deleted: [], skippedGit: true };
      }
      if (hostPath === '/tmp/work-stale') {
        return { added: ['after-fs-event.md'], modified: [], deleted: [], skippedGit: true };
      }
      return { added: [], modified: [], deleted: [], skippedGit: true };
    },
  });

  assert.equal(dirtyRes.dirty, true);
  assert.equal(dirtyRes.totalChanged, 3);
  assert.deepEqual(
    dirtyRes.changes.map((c) => c.mountName),
    ['work-cached', 'work-adv', 'work-stale'],
  );
  // g-cached hit fresh radar cache (0 previewDiffAsync call); g-advanced and g-stale-cache used previewDiffAsync!
  assert.deepEqual(asyncDiffCalls, [
    { hostPath: '/tmp/work-adv', snapshotPath: '/tmp/snaps/a2' },
    { hostPath: '/tmp/work-stale', snapshotPath: '/tmp/snaps/s1' },
  ]);

  // 3. Structural invariants in vm-manager.ts: ZERO sync previewDiff / refreshNow, decoupled takeover, daemon dispose
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  assert.doesNotMatch(
    vmMgrSrc,
    /this\.timeMachine\.previewDiff\(/,
    'vm-manager.ts MUST NOT call synchronous timeMachine.previewDiff on the Electron main thread',
  );
  assert.doesNotMatch(
    vmMgrSrc,
    /this\.folderRadar\.refreshNow\(/,
    'vm-manager.ts async flows MUST use folderRadar.refreshNowAsync instead of blocking refreshNow',
  );
  assert.doesNotMatch(
    vmMgrSrc,
    /await\s+this\.ensureRwTakeoverBaselines\(/,
    'takeoverVm() MUST NOT await ensureRwTakeoverBaselines() before releasing control',
  );
  assert.match(vmMgrSrc, /runDecoupledHumanTakeover\(/);
  assert.match(vmMgrSrc, /inspectDirtySharedFoldersSinceLastCheckpointAsync\(\)/);
  assert.match(vmMgrSrc, /case 'vm\.folder_diff':/);
  assert.match(vmMgrSrc, /this\.timeMachine\.previewDiffAsync\(/);
  assert.match(vmMgrSrc, /this\.timeMachine\.dispose\(\)/);

  // 4. Live execution of apps/batonpass/src/ui/timeline.js (Codex §4 stale checkpoint selection trap)
  const makeMockEl = (tag = 'div', id = '') => {
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const attrs = new Map<string, string>();
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id,
      textContent: '',
      value: '',
      min: '',
      max: '',
      disabled: false,
      title: '',
      type: '',
      src: '',
      dataset: {} as Record<string, string>,
      childNodes: [] as unknown[],
      classList: {
        add: (...names: string[]) => names.forEach((n) => classes.add(n)),
        remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
        toggle: (name: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
        contains: (name: string) => classes.has(name),
      },
      set className(v: string) {
        classes.clear();
        for (const p of String(v).split(/\s+/).filter(Boolean)) classes.add(p);
      },
      get className() {
        return [...classes].join(' ');
      },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => {
        attrs.delete(k);
        if (k === 'src') el.src = '';
      },
      appendChild: (child: unknown) => {
        (el.childNodes as unknown[]).push(child);
        return child;
      },
      append: (...children: unknown[]) => {
        (el.childNodes as unknown[]).push(...children);
      },
      querySelectorAll: () => [],
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      dispatch: async (ev: string, payload: unknown = {}) => {
        for (const fn of listeners.get(ev) ?? []) {
          await fn(payload);
        }
      },
    };
    // Clear childNodes whenever textContent is reset to '' (matching real DOM)
    let _text = '';
    Object.defineProperty(el, 'textContent', {
      get: () => _text,
      set: (v: string) => {
        _text = String(v);
        (el.childNodes as unknown[]).length = 0;
      },
    });
    return el;
  };

  const elements = new Map<string, ReturnType<typeof makeMockEl>>();
  for (const id of [
    'tl-vm-chip',
    'btn-toggle-recording',
    'btn-create-checkpoint',
    'btn-export-jsonl',
    'tl-recovery-banner',
    'tl-recovery-text',
    'btn-ack-recovery',
    'tl-rewind-banner',
    'tl-rewind-text',
    'tl-rewind-hint',
    'tl-cp-count',
    'tl-cp-pos',
    'tl-cp-slider',
    'tl-cp-track',
    'tl-thumb-img',
    'tl-thumb-empty',
    'tl-cp-trigger',
    'tl-cp-label',
    'tl-cp-seq',
    'tl-cp-time',
    'tl-cp-snaps',
    'tl-rewind-instruction',
    'btn-rewind',
    'tl-step-count',
    'tl-filter-group',
    'tl-steps-list',
    'tl-toast',
  ]) {
    elements.set(id, makeMockEl('div', id));
  }

  let onStateCb: ((payload: unknown) => void) | null = null;
  const rewindCalls: Array<{ checkpointId: string; instruction?: string }> = [];
  const makeState = (checkpoints: Array<Record<string, unknown>>) => ({
    vmState: 'running',
    humanTakeover: false,
    guestConnected: true,
    recordingEnabled: false,
    recordingStatus: 'off',
    recoveryRequired: false,
    totalSteps: 3,
    steps: [],
    checkpoints,
    pendingRewind: null,
  });

  const initialPayload = makeState([
    { checkpointId: 'cp_1', seq: 1, timestamp: 1000, label: 'Initial Clean', trigger: 'baseline', sharedFolderSnapshots: [], changedFileCount: 0 },
    { checkpointId: 'cp_2', seq: 2, timestamp: 2000, label: 'Draft A', trigger: 'file_change', sharedFolderSnapshots: [], changedFileCount: 1 },
    { checkpointId: 'cp_3', seq: 3, timestamp: 3000, label: 'Draft B', trigger: 'manual', sharedFolderSnapshots: [], changedFileCount: 2 },
  ]);

  const timelineBridge = {
    getState: async () => ({ ok: true, payload: initialPayload }),
    onState: (cb: (payload: unknown) => void) => {
      onStateCb = cb;
    },
    setRecording: async () => ({ ok: true, payload: initialPayload }),
    acknowledgeRecovery: async () => ({ ok: true, payload: initialPayload }),
    createCheckpoint: async () => ({ ok: true, payload: initialPayload }),
    rewind: async (checkpointId: string, instruction?: string) => {
      rewindCalls.push({ checkpointId, instruction });
      return { ok: true, restoredMountNames: [], payload: initialPayload };
    },
    exportJsonl: async () => ({ ok: true, lineCount: 1 }),
  };

  class MockHTMLElement {}
  const tlSrc = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.js'), 'utf8');
  const sandbox: Record<string, unknown> = {
    HTMLElement: MockHTMLElement,
    document: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => makeMockEl(tag),
    },
    window: {
      __batonpassTimeline: timelineBridge,
    },
  };
  vm.runInNewContext(tlSrc, sandbox);
  // Wait for getState() promise microtask
  await new Promise((r) => setImmediate(r));

  const cpTrackEl = elements.get('tl-cp-track')!;
  const cpLabelEl = elements.get('tl-cp-label')!;
  const cpTriggerEl = elements.get('tl-cp-trigger')!;
  const btnRewind = elements.get('btn-rewind')!;

  // Initial load selects latest checkpoint (cp_3) and enables rewind
  assert.equal(cpLabelEl.textContent, 'Draft B');
  assert.equal(btnRewind.disabled, false);

  // User explicitly clicks cp_1
  const cp1Btn = (cpTrackEl.childNodes as Array<ReturnType<typeof makeMockEl>>)[0]!;
  await (cp1Btn.dispatch as (ev: string) => Promise<void>)('click');
  assert.equal(cpLabelEl.textContent, 'Initial Clean');
  assert.equal(btnRewind.disabled, false);

  // State refreshes and cp_1 is evicted (replaced by cp_2, cp_3, cp_4) -> MUST NOT jump to cp_4!
  onStateCb!(
    makeState([
      { checkpointId: 'cp_2', seq: 2, timestamp: 2000, label: 'Draft A', trigger: 'file_change', sharedFolderSnapshots: [], changedFileCount: 1 },
      { checkpointId: 'cp_3', seq: 3, timestamp: 3000, label: 'Draft B', trigger: 'manual', sharedFolderSnapshots: [], changedFileCount: 2 },
      { checkpointId: 'cp_4', seq: 4, timestamp: 4000, label: 'Newest Draft C', trigger: 'manual', sharedFolderSnapshots: [], changedFileCount: 3 },
    ]),
  );

  assert.notEqual(
    cpLabelEl.textContent,
    'Newest Draft C',
    'Evicted selected checkpoint MUST NEVER silently switch target to newest checkpoint',
  );
  assert.match(String(cpLabelEl.textContent), /已过期或不可用/);
  assert.equal((cpTriggerEl.dataset as Record<string, string>).trigger, 'stale');
  assert.equal(btnRewind.disabled, true, 'Rewind button MUST be disabled when selected checkpoint disappeared');
  for (const node of cpTrackEl.childNodes as Array<ReturnType<typeof makeMockEl>>) {
    assert.equal(
      (node.classList as { contains: (s: string) => boolean }).contains('selected'),
      false,
      'No checkpoint node should be highlighted as selected while previous selection is stale',
    );
  }

  // Even a forced click on btnRewind while stale MUST NOT submit any rewind IPC call!
  await (btnRewind.dispatch as (ev: string) => Promise<void>)('click');
  assert.equal(rewindCalls.length, 0, 'Stale selection must submit ZERO rewind IPC calls');

  // Once user explicitly clicks a valid checkpoint (cp_2), rewind re-enables and targets cp_2 cleanly
  const cp2Btn = (cpTrackEl.childNodes as Array<ReturnType<typeof makeMockEl>>)[0]!;
  await (cp2Btn.dispatch as (ev: string) => Promise<void>)('click');
  assert.equal(cpLabelEl.textContent, 'Draft A');
  assert.equal(btnRewind.disabled, false);
  await (btnRewind.dispatch as (ev: string) => Promise<void>)('click');
  assert.equal(rewindCalls.length, 1);
  assert.equal(rewindCalls[0]!.checkpointId, 'cp_2');
});

test('Stage 5B (#310): Codex P1-3 tri-state dirty detection, ProcessTreeStore bookmark/fork privacy, live timeline.js Three-Position UI & SVG tree, and Glass/VmManager/SeatManager invariants', async () => {
  // 1. Codex P1-3 tri-state inspectDirtySharedFoldersAsync: clean | dirty | unknown (NEVER silently mask snapshot_missing/scan_error as clean!)
  const rwGrantA = {
    id: 'g-a',
    hostPath: '/tmp/proj-a',
    mountName: 'proj-a',
    mode: 'rw' as const,
    enabled: true,
    addedAt: 1,
    lastSnapshotId: 'snap-a1',
  };
  const rwGrantB = {
    id: 'g-b',
    hostPath: '/tmp/proj-b',
    mountName: 'proj-b',
    mode: 'rw' as const,
    enabled: true,
    addedAt: 1,
    lastSnapshotId: 'snap-b1',
  };

  // 1a. Clean case
  const cleanRes = await inspectDirtySharedFoldersAsync({
    grants: [rwGrantA],
    lastCheckpointSnapshotByGrant: new Map([['g-a', 'snap-a1']]),
    listSnapshots: () => [
      {
        snapshotId: 'snap-a1',
        grantId: 'g-a',
        hostPath: '/tmp/proj-a',
        snapshotPath: '/tmp/snaps/a1',
        createdAt: 1,
        fileCount: 2,
        method: 'apfs_clonefile',
      },
    ],
    getCachedDiff: () => null,
    canUseCachedDiff: () => false,
    previewDiffAsync: async () => ({ added: [], modified: [], deleted: [], skippedGit: true }),
  });
  assert.equal(cleanRes.status, 'clean');
  assert.equal(cleanRes.dirty, false);
  assert.equal(cleanRes.unknownGrants.length, 0);

  // 1b. Unknown case: snapshot_missing + scan_error MUST return status === 'unknown' (NOT 'clean'!)
  const unknownRes = await inspectDirtySharedFoldersAsync({
    grants: [rwGrantA, rwGrantB],
    lastCheckpointSnapshotByGrant: new Map([
      ['g-a', 'snap-evicted'],
      ['g-b', 'snap-b1'],
    ]),
    listSnapshots: (grantId) =>
      grantId === 'g-b'
        ? [
            {
              snapshotId: 'snap-b1',
              grantId: 'g-b',
              hostPath: '/tmp/proj-b',
              snapshotPath: '/tmp/snaps/b1',
              createdAt: 1,
              fileCount: 1,
              method: 'apfs_clonefile',
            },
          ]
        : [],
    getCachedDiff: () => null,
    canUseCachedDiff: () => false,
    previewDiffAsync: async () => {
      throw new Error('EACCES: simulated disk read failure');
    },
  });
  assert.equal(unknownRes.status, 'unknown');
  assert.equal(unknownRes.dirty, false);
  assert.equal(unknownRes.unknownGrants.length, 2);
  assert.deepEqual(
    unknownRes.unknownGrants.map((u) => ({ grantId: u.grantId, reason: u.reason })),
    [
      { grantId: 'g-a', reason: 'snapshot_missing' },
      { grantId: 'g-b', reason: 'scan_error' },
    ],
  );

  // 1c. Partial-dirty + unknown: returns status === 'dirty' while preserving unknownGrants so VmManager marks checkpoint 'partial'
  const mixedRes = await inspectDirtySharedFoldersAsync({
    grants: [rwGrantA, rwGrantB],
    lastCheckpointSnapshotByGrant: new Map([
      ['g-a', 'snap-a1'],
      ['g-b', 'snap-missing'],
    ]),
    listSnapshots: (grantId) =>
      grantId === 'g-a'
        ? [
            {
              snapshotId: 'snap-a1',
              grantId: 'g-a',
              hostPath: '/tmp/proj-a',
              snapshotPath: '/tmp/snaps/a1',
              createdAt: 1,
              fileCount: 2,
              method: 'apfs_clonefile',
            },
          ]
        : [],
    getCachedDiff: () => null,
    canUseCachedDiff: () => false,
    previewDiffAsync: async () => ({
      added: ['draft.md'],
      modified: [],
      deleted: [],
      skippedGit: true,
    }),
  });
  assert.equal(mixedRes.status, 'unknown', 'Any missing/errored grant MUST mark overall scan status unknown');
  assert.equal(mixedRes.dirty, true);
  assert.equal(mixedRes.totalChanged, 1);
  assert.equal(mixedRes.unknownGrants.length, 1);
  assert.equal(mixedRes.unknownGrants[0]?.reason, 'snapshot_missing');

  // 2. ProcessTreeStore real-disk mark_here + sealed fork (isolated CoW draft, 0 hostPath/draftRootPath leak)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-stage5b-pt-'));
  fs.chmodSync(tmpRoot, 0o700);
  const fakeHome = path.join(tmpRoot, 'home');
  const workDir = path.join(fakeHome, 'Work', 'report');
  const tm = new ApfsFolderTimeMachine({
    snapshotsDir: path.join(tmpRoot, 'snaps'),
    maxSnapshotsPerGrant: 5,
    homeDir: fakeHome,
  });
  try {
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'summary.md'), '# V1 Baseline\n', 'utf8');
    const grant = {
      id: 'g-report',
      hostPath: workDir,
      mountName: 'report',
      mode: 'rw' as const,
      enabled: true,
      addedAt: 1000,
    };
    const snap1 = await tm.createSnapshot(grant, 'v1');
    const ptStore = new ProcessTreeStore({
      storePath: path.join(tmpRoot, 'state', 'process-tree.json'),
      draftsDir: path.join(tmpRoot, 'drafts'),
    });
    const sealedNode = ptStore.recordSealedCheckpoint(
      {
        checkpointId: 'cp_sealed_1',
        seq: 2,
        timestamp: 2000,
        label: '已封存基线',
        trigger: 'manual',
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: '/Volumes/My Shared Files/report',
            snapshotId: snap1.snapshotId,
            fileCount: snap1.fileCount,
            method: snap1.method,
          },
        ],
        changedFileCount: 1,
      },
      { kind: 'sealed' },
    );
    const markerNode = ptStore.recordBookmark({
      label: '这里感觉不错',
      seq: 3,
      sealOnNextSave: false,
    });
    assert.equal(markerNode.kind, 'marker');
    assert.equal(markerNode.fileBaseNodeId, sealedNode.nodeId);

    const forked = await ptStore.forkBranchFromNode({
      nodeId: sealedNode.nodeId,
      label: '方案 B 草稿',
      timeMachine: tm,
      resolveGrant: (id) => (id === grant.id ? grant : null),
    });
    assert.equal(forked.branch.status, 'draft');
    assert.equal('draftRootPath' in forked.branch, false, 'Sanitized branch MUST strip draftRootPath');
    assert.equal(forked.positions.liveBranchId, 'br_main', 'Forking MUST NOT mutate Position 2 liveBranchId');
    assert.equal(forked.positions.candidateBranchId, forked.branch.branchId);
    assert.equal(forked.positions.candidateStatus, 'draft_ready');

    const sanitizedState = ptStore.toSanitizedState({
      workspaceGeneration: 2,
      controlOwner: 'Agent',
      steps: [
        {
          id: 'st_1',
          seq: 1,
          timestamp: 1500,
          source: 'agent',
          kind: 'click',
          appName: 'Pages',
          summary: '点击标题栏',
        },
        {
          id: 'st_2',
          seq: 2,
          timestamp: 1800,
          source: 'agent',
          kind: 'type_summary',
          appName: 'Pages',
          summary: '输入正文段落（18 字符）',
        },
        {
          id: 'st_3',
          seq: 3,
          timestamp: 2500,
          source: 'human',
          kind: 'click',
          appName: 'Finder',
          summary: '检查共享文件夹',
        },
      ],
    });
    const serializedPt = JSON.stringify(sanitizedState);
    assert.ok(!serializedPt.includes(tmpRoot), 'Sanitized ProcessTreeState MUST NOT leak host paths');
    assert.ok(!serializedPt.includes('draftRootPath'));
    assert.ok(sanitizedState.episodes.length >= 2, 'Semantic episodes must group steps cleanly');

    // 3. Live execution of upgraded apps/batonpass/src/ui/timeline.js in Process Tree mode (node:vm)
    const makeMockEl = (tag = 'div', id = '') => {
      const classes = new Set<string>();
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const attrs = new Map<string, string>();
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        id,
        value: '',
        min: '',
        max: '',
        disabled: false,
        title: '',
        type: '',
        src: '',
        style: {} as Record<string, string>,
        dataset: {} as Record<string, string>,
        childNodes: [] as unknown[],
        classList: {
          add: (...names: string[]) => names.forEach((n) => classes.add(n)),
          remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
          toggle: (name: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(name)) classes.delete(name);
              else classes.add(name);
            } else if (force) {
              classes.add(name);
            } else {
              classes.delete(name);
            }
          },
          contains: (name: string) => classes.has(name),
        },
        set className(v: string) {
          classes.clear();
          for (const p of String(v).split(/\s+/).filter(Boolean)) classes.add(p);
        },
        get className() {
          return [...classes].join(' ');
        },
        setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => {
          attrs.delete(k);
          if (k === 'src') el.src = '';
        },
        appendChild: (child: unknown) => {
          (el.childNodes as unknown[]).push(child);
          return child;
        },
        append: (...children: unknown[]) => {
          (el.childNodes as unknown[]).push(...children);
        },
        querySelectorAll: () => [],
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatch: async (ev: string, payload: unknown = {}) => {
          for (const fn of listeners.get(ev) ?? []) {
            await fn(payload);
          }
        },
      };
      let _text = '';
      Object.defineProperty(el, 'textContent', {
        get: () => _text,
        set: (v: string) => {
          _text = String(v);
          (el.childNodes as unknown[]).length = 0;
        },
      });
      return el;
    };

    const allIds = [
      'tl-vm-chip',
      'btn-toggle-recording',
      'btn-create-checkpoint',
      'btn-export-jsonl',
      'tl-recovery-banner',
      'tl-recovery-text',
      'btn-ack-recovery',
      'tl-rewind-banner',
      'tl-rewind-text',
      'tl-rewind-hint',
      'tl-positions-strip',
      'pos-view-title',
      'pos-view-meta',
      'pos-live-owner',
      'pos-live-phase',
      'pos-live-title',
      'pos-live-meta',
      'btn-mark-here',
      'btn-takeover-live',
      'pos-candidate-title',
      'pos-candidate-meta',
      'btn-compare-candidate',
      'tl-cp-count',
      'tl-cp-pos',
      'tl-tree-wrap',
      'tl-tree-canvas',
      'tl-tree-svg',
      'tl-tree-nodes-layer',
      'tl-legacy-slider-wrap',
      'tl-cp-slider',
      'tl-cp-track',
      'tl-thumb-img',
      'tl-thumb-empty',
      'tl-cp-trigger',
      'tl-cp-label',
      'tl-cp-seq',
      'tl-cp-time',
      'tl-cp-snaps',
      'tl-node-honest-notice',
      'tl-node-honest-text',
      'btn-jump-file-base',
      'tl-node-actions',
      'btn-node-star',
      'btn-node-reject',
      'btn-node-fork',
      'btn-node-compare',
      'tl-diff-drawer',
      'tl-diff-title',
      'tl-diff-stats',
      'tl-diff-body',
      'btn-close-diff',
      'tl-rewind-instruction',
      'btn-rewind',
      'tl-view-mode-group',
      'btn-view-episodes',
      'btn-view-steps',
      'tl-step-count',
      'tl-filter-group',
      'tl-steps-list',
      'tl-toast',
    ];
    const elements = new Map<string, ReturnType<typeof makeMockEl>>();
    for (const id of allIds) elements.set(id, makeMockEl('div', id));

    const partialNode = ptStore.recordSealedCheckpoint(
      {
        checkpointId: 'cp_partial_1',
        seq: 4,
        timestamp: 3000,
        label: '降级部分检查点',
        trigger: 'file_change',
        sharedFolderSnapshots: [],
        changedFileCount: 0,
      },
      { kind: 'partial', note: '目录扫描异常' },
    );
    const ptState = ptStore.toSanitizedState({
      workspaceGeneration: 2,
      controlOwner: 'Agent',
      steps: sanitizedState.episodes.flatMap((e) => e.steps),
    });

    const ipcCalls: Array<{ fn: string; args: unknown[] }> = [];
    let onStateCb: ((payload: unknown) => void) | null = null;
    const makeTreePayload = (tree: typeof ptState) => ({
      vmState: 'running',
      humanTakeover: false,
      guestConnected: true,
      recordingEnabled: false,
      recordingStatus: 'off',
      workspaceRevision: 1,
      recoveryRequired: false,
      recoveryReason: null,
      totalSteps: 3,
      steps: sanitizedState.episodes.flatMap((e) => e.steps),
      checkpoints: [],
      pendingRewind: null,
      liveAction: {
        actionId: 'act_preview_1',
        phase: 'preview',
        kind: 'click',
        label: '点击「导出报告」',
        source: 'agent',
        cancellable: true,
        startedAt: 4000,
        updatedAt: 4000,
      },
      processTree: tree,
    });

    const initialPayload = makeTreePayload(ptState);
    const bridge = {
      getState: async () => ({ ok: true, payload: initialPayload }),
      onState: (cb: (p: unknown) => void) => {
        onStateCb = cb;
      },
      markHere: async () => {
        ipcCalls.push({ fn: 'markHere', args: [] });
        return { ok: true, node: markerNode, payload: initialPayload };
      },
      selectViewNode: async (nodeId: string | null) => {
        ipcCalls.push({ fn: 'selectViewNode', args: [nodeId] });
        return { ok: true, positions: ptState.positions, payload: initialPayload };
      },
      forkBranch: async (nodeId: string, label?: string) => {
        ipcCalls.push({ fn: 'forkBranch', args: [nodeId, label] });
        return { ok: true, branch: forked.branch, rootNode: forked.rootNode, payload: initialPayload };
      },
      forkAndSwitch: async (nodeId: string, opts?: unknown) => {
        ipcCalls.push({ fn: 'forkAndSwitch', args: [nodeId, opts] });
        return { ok: true, branch: forked.branch, activeNode: forked.rootNode, payload: initialPayload };
      },
      switchBranch: async (branchId: string, opts?: unknown) => {
        ipcCalls.push({ fn: 'switchBranch', args: [branchId, opts] });
        return { ok: true, branch: forked.branch, activeNode: forked.rootNode, payload: initialPayload };
      },
      compareNodes: async (nodeId: string, target?: string) => {
        ipcCalls.push({ fn: 'compareNodes', args: [nodeId, target] });
        return {
          ok: true,
          diff: {
            fromNodeId: nodeId,
            toNodeId: target ?? 'live',
            comparedAt: 5000,
            totalAdded: 1,
            totalModified: 1,
            totalDeleted: 0,
            totalChanged: 2,
            folders: [
              {
                grantId: 'g-report',
                mountName: 'report',
                guestPath: '/Volumes/My Shared Files/report',
                added: ['notes.txt'],
                modified: ['summary.md'],
                deleted: [],
                skippedGit: true,
              },
            ],
          },
        };
      },
      toggleStar: async (nodeId: string) => {
        ipcCalls.push({ fn: 'toggleStar', args: [nodeId] });
        return { ok: true, node: { ...sealedNode, starred: true }, payload: initialPayload };
      },
      toggleReject: async (nodeId: string) => {
        ipcCalls.push({ fn: 'toggleReject', args: [nodeId] });
        return { ok: true, node: { ...sealedNode, rejected: true }, payload: initialPayload };
      },
      takeoverLive: async () => {
        ipcCalls.push({ fn: 'takeoverLive', args: [] });
        return { ok: true, payload: initialPayload };
      },
      rewind: async (checkpointId: string) => {
        ipcCalls.push({ fn: 'rewind', args: [checkpointId] });
        return { ok: true, restoredMountNames: ['report'], payload: initialPayload };
      },
      setRecording: async () => ({ ok: true, payload: initialPayload }),
      acknowledgeRecovery: async () => ({ ok: true, payload: initialPayload }),
      createCheckpoint: async () => ({ ok: true, payload: initialPayload }),
      exportJsonl: async () => ({ ok: true, lineCount: 3 }),
    };

    class MockHTMLElement {}
    const tlSrc = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.js'), 'utf8');
    vm.runInNewContext(tlSrc, {
      HTMLElement: MockHTMLElement,
      document: {
        getElementById: (id: string) => elements.get(id) ?? null,
        createElement: (tag: string) => makeMockEl(tag),
        createElementNS: (_ns: string, tag: string) => makeMockEl(tag),
      },
      window: { __batonpassTimeline: bridge },
    });
    await new Promise((r) => setImmediate(r));

    // Three-Position Strip & liveAction preview chip populated
    assert.equal(
      (elements.get('tl-positions-strip')!.classList as { contains: (c: string) => boolean }).contains('hidden'),
      false,
    );
    assert.match(String(elements.get('pos-live-phase')!.textContent), /预览/);
    assert.match(String(elements.get('pos-candidate-title')!.textContent), /方案 B 草稿/);

    // SVG branching edges + `● 此刻 (NOW)` rendered
    const svgEdges = elements.get('tl-tree-svg')!.childNodes as Array<ReturnType<typeof makeMockEl>>;
    assert.ok(svgEdges.length >= 2, 'SVG process tree must render parent/fork edges');
    const treeLayerChildren = elements.get('tl-tree-nodes-layer')!.childNodes as Array<
      ReturnType<typeof makeMockEl>
    >;
    assert.ok(
      treeLayerChildren.some((c) => c.id === 'tl-tree-now-pill'),
      'Process tree must render pulsing NOW indicator at active branch tip',
    );

    // Click 'partial' node (initially selected as live head) -> honest notice visible, fork & rewind DISABLED!
    assert.equal(elements.get('tl-cp-label')!.textContent, partialNode.label);
    assert.equal(
      (elements.get('tl-node-honest-notice')!.classList as { contains: (c: string) => boolean }).contains('hidden'),
      false,
    );
    assert.equal(elements.get('btn-node-fork')!.disabled, true);
    assert.equal(elements.get('btn-rewind')!.disabled, true);

    // Click 'marker' node -> honest notice + jump-to-fileBaseNodeId visible, fork & rewind DISABLED!
    const markerBtn = treeLayerChildren.find(
      (c) => (c.dataset as Record<string, string>)?.nodeId === markerNode.nodeId,
    );
    assert.ok(markerBtn);
    await (markerBtn!.dispatch as (ev: string) => Promise<void>)('click');
    await new Promise((r) => setImmediate(r));
    assert.equal(elements.get('tl-cp-label')!.textContent, '这里感觉不错');
    assert.equal(elements.get('btn-node-fork')!.disabled, true);
    assert.equal(elements.get('btn-rewind')!.disabled, true);
    assert.ok(
      ipcCalls.some((c) => c.fn === 'selectViewNode' && c.args[0] === markerNode.nodeId),
    );

    // Click `#btn-jump-file-base` -> jumps Position 1 directly to sealed ancestor (`sealedNode`), enabling Fork & Rewind!
    await (elements.get('btn-jump-file-base')!.dispatch as (ev: string) => Promise<void>)('click');
    await new Promise((r) => setImmediate(r));
    assert.equal(elements.get('tl-cp-label')!.textContent, sealedNode.label);
    assert.equal(elements.get('btn-node-fork')!.disabled, false);
    assert.equal(elements.get('btn-rewind')!.disabled, false);

    // Trigger Compare, Star, Reject, Mark Here, and Unified Fork-and-Switch
    await (elements.get('btn-node-compare')!.dispatch as (ev: string) => Promise<void>)('click');
    await (elements.get('btn-node-star')!.dispatch as (ev: string) => Promise<void>)('click');
    await (elements.get('btn-node-reject')!.dispatch as (ev: string) => Promise<void>)('click');
    await (elements.get('btn-mark-here')!.dispatch as (ev: string) => Promise<void>)('click');
    await (elements.get('btn-rewind')!.dispatch as (ev: string) => Promise<void>)('click');
    assert.ok(ipcCalls.some((c) => c.fn === 'compareNodes' && c.args[0] === sealedNode.nodeId));
    assert.ok(ipcCalls.some((c) => c.fn === 'toggleStar' && c.args[0] === sealedNode.nodeId));
    assert.ok(ipcCalls.some((c) => c.fn === 'toggleReject' && c.args[0] === sealedNode.nodeId));
    assert.ok(ipcCalls.some((c) => c.fn === 'markHere'));
    assert.ok(ipcCalls.some((c) => c.fn === 'forkAndSwitch' && c.args[0] === sealedNode.nodeId));

    // Inline diff drawer opened cleanly with sanitized guestPath (zero hostPath!)
    assert.equal(
      (elements.get('tl-diff-drawer')!.classList as { contains: (c: string) => boolean }).contains('hidden'),
      false,
    );
    assert.match(String(elements.get('tl-diff-stats')!.textContent), /\+1 \/ ~1 \/ -0/);

    // Bottom Dual-View Switcher: default Semantic Episodes renders collapsible cards -> switch to Raw Steps!
    const episodeCards = elements.get('tl-steps-list')!.childNodes as Array<ReturnType<typeof makeMockEl>>;
    assert.ok(episodeCards.length >= 2, 'Default bottom view must render semantic episode cards');
    assert.ok(
      episodeCards.every((c) =>
        (c.classList as { contains: (k: string) => boolean }).contains('tl-episode-card'),
      ),
    );
    // Expand first episode card -> renders preserved original steps inside body
    const firstHead = (episodeCards[0]!.childNodes as Array<ReturnType<typeof makeMockEl>>)[0]!;
    await (firstHead.dispatch as (ev: string) => Promise<void>)('click');
    const expandedCards = elements.get('tl-steps-list')!.childNodes as Array<ReturnType<typeof makeMockEl>>;
    assert.equal((expandedCards[0]!.childNodes as unknown[]).length, 2, 'Expanded episode must show body');

    // Switch to Raw Steps
    await (elements.get('btn-view-steps')!.dispatch as (ev: string) => Promise<void>)('click');
    const rawStepRows = elements.get('tl-steps-list')!.childNodes as Array<ReturnType<typeof makeMockEl>>;
    assert.ok(
      rawStepRows.some((r) =>
        (r.classList as { contains: (k: string) => boolean }).contains('tl-step-row'),
      ),
      'Switching to raw steps view must render step rows',
    );

    // Stage 5B Stale-Selection Guard: if currently selected node (forked.rootNode) disappears on refresh -> NEVER jump!
    const prunedTree = {
      ...ptState,
      nodes: ptState.nodes.filter((n) => n.nodeId !== forked.rootNode.nodeId),
    };
    onStateCb!(makeTreePayload(prunedTree));
    assert.equal((elements.get('tl-cp-trigger')!.dataset as Record<string, string>).trigger, 'stale');
    assert.equal(elements.get('btn-rewind')!.disabled, true);
    const transitionsBeforeStaleClick = ipcCalls.filter(
      (c) => c.fn === 'rewind' || c.fn === 'forkAndSwitch' || c.fn === 'switchBranch',
    ).length;
    await (elements.get('btn-rewind')!.dispatch as (ev: string) => Promise<void>)('click');
    assert.equal(
      ipcCalls.filter(
        (c) => c.fn === 'rewind' || c.fn === 'forkAndSwitch' || c.fn === 'switchBranch',
      ).length,
      transitionsBeforeStaleClick,
      'Stale ProcessTree node selection must submit ZERO branch-transition IPC calls',
    );
  } finally {
    tm.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 4. Stage 5B Structural & Security Invariants (4-button topbar, guidebar pills, 0 innerHTML, 0 MCP ProcessTree exposure)
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const tlHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.html'), 'utf8');
  const tlJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.js'), 'utf8');
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  const tlPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'timeline-preload.cts'),
    'utf8',
  );

  const actionsMatch = glassHtml.match(/<div class="macos-tb-actions">([\s\S]*?)<\/div>/);
  assert.ok(actionsMatch);
  const topBtnIds = [...actionsMatch![1]!.matchAll(/<button[^>]+id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    topBtnIds,
    ['btn-macos-process-tree', 'btn-macos-spatial-steer', 'btn-macos-more', 'btn-vm-takeover', 'btn-vm-handoff'],
    'macOS topbar .macos-tb-actions MUST remain strictly the 5 core buttons',
  );
  assert.match(glassHtml, /id="macos-live-phase-chip"/);
  assert.match(glassHtml, /id="btn-guide-mark-here"/);
  assert.match(glassHtml, /id="btn-guide-process-tree"/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(glassJs));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(tlJs));
  assert.match(tlHtml, /id="tl-positions-strip"/);
  assert.match(tlHtml, /id="tl-tree-svg"/);
  assert.match(tlHtml, /id="btn-view-episodes"/);

  for (const action of [
    'mark_here',
    'select_view_node',
    'fork_branch',
    'compare_nodes',
    'toggle_star',
    'toggle_reject',
    'takeover_live',
  ]) {
    assert.match(vmMgrSrc, new RegExp(`case '${action}':`));
    assert.match(tlPreload, new RegExp(`action:\\s*'${action}'`));
  }
  assert.match(vmMgrSrc, /new ProcessTreeStore\(/);
  assert.match(vmMgrSrc, /this\.processTree\.getProtectedSnapshotIdsByGrant\(\)/);
  assert.match(vmMgrSrc, /scan\.status === 'unknown'/);
  assert.ok(
    !/ProcessTreeStore|fork_branch|compare_nodes|select_view_node|toggle_star|toggle_reject|takeover_live/.test(
      seatMgrSrc,
    ),
    'SeatManager / MCP backend MUST have ZERO ProcessTreeStore or process-tree IPC exposure',
  );

  // Verify ⋯ menu exposes mark_here cleanly
  const moreMenu = buildVmMoreMenuItems({
    state: 'running',
    docked: true,
    guestConnected: true,
    guestPermsReady: true,
    spatialTool: 'none',
    spatialFenceCount: 0,
    spatialDirectiveCount: 0,
    membraneDropCount: 0,
    activeFolderCount: 1,
    folderChangedCount: 0,
  });
  const markHereItem = moreMenu.find(
    (i) => (i.type === 'normal' || i.type === 'checkbox') && i.action === 'mark_here',
  );
  assert.ok(markHereItem && markHereItem.type === 'normal' && markHereItem.enabled === true);
  assert.match(markHereItem.label, /标在这里/);
});

test('Stage 5B-UX (#315): compactCard top-right live layout, transactional fork_and_switch / switch_branch (auto-save + fail-closed unknown + commit-first), and live glass.js inline card-based Process Tree UI', async () => {
  // 1. computeCompactLiveCardRect + buildVmDockFramePayload({ processTreeOpen }) + exit_process_tree NDJSON parsing
  const smallCard = computeCompactLiveCardRect({ x: 100, y: 120, width: 600, height: 500 });
  assert.deepEqual(smallCard, { x: 464, y: 136, width: 220, height: 140 }); // clamped to min 220x140

  const midCard = computeCompactLiveCardRect({ x: 50, y: 80, width: 1000, height: 700 });
  assert.deepEqual(midCard, { x: 754, y: 96, width: 280, height: 175 });

  const largeCard = computeCompactLiveCardRect({ x: 0, y: 0, width: 1600, height: 1000 });
  assert.deepEqual(largeCard, { x: 1272, y: 16, width: 312, height: 195 }); // clamped to max 312

  const compactDock = buildVmDockFramePayload({
    docked: true,
    activeSurface: 'macos',
    displayMode: 'full',
    viewport: { x: 50, y: 80, width: 1000, height: 700 },
    pinnedOnTop: true,
    processTreeOpen: true,
  });
  assert.deepEqual(compactDock, {
    docked: true,
    visible: true,
    x: 754,
    y: 96,
    width: 280,
    height: 175,
    pinnedOnTop: true,
    compactCard: true,
  });

  const fullDock = buildVmDockFramePayload({
    docked: true,
    activeSurface: 'macos',
    displayMode: 'full',
    viewport: { x: 50, y: 80, width: 1000, height: 700 },
    pinnedOnTop: true,
    processTreeOpen: false,
  });
  assert.equal(fullDock.compactCard, false);
  assert.equal(fullDock.width, 1000);
  assert.equal(fullDock.height, 700);

  const webTabDock = buildVmDockFramePayload({
    docked: true,
    activeSurface: 'web',
    displayMode: 'full',
    viewport: { x: 50, y: 80, width: 1000, height: 700 },
    pinnedOnTop: true,
    processTreeOpen: true,
  });
  assert.equal(webTabDock.visible, false);
  assert.equal(webTabDock.compactCard, false);

  const exitEv = parseVmHostNdjsonLine(JSON.stringify({ event: 'ui_action', action: 'exit_process_tree' }));
  assert.deepEqual(exitEv, { event: 'ui_action', action: 'exit_process_tree' });

  // 2. Real-disk transactional executeProcessTreeBranchTransition: fail-closed unknown, auto-save dirty branch A,
  //    commit-first restore before activating branch B, zero redundant drafts/ copy, and seamless B -> A switchback!
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-stage5b-ux-'));
  fs.chmodSync(tmpRoot, 0o700);
  const fakeHome = path.join(tmpRoot, 'home');
  const workDir = path.join(fakeHome, 'Work', 'pitch-deck');
  const draftsDir = path.join(tmpRoot, 'drafts');
  const tm = new ApfsFolderTimeMachine({
    snapshotsDir: path.join(tmpRoot, 'snaps'),
    maxSnapshotsPerGrant: 2, // Aggressive N=2 pruning to prove saved branch snapshots remain protected!
    homeDir: fakeHome,
  });
  try {
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'summary.md'), '# V1 Original\n', 'utf8');

    const grant = {
      id: 'g-pitch',
      hostPath: workDir,
      mountName: 'pitch-deck',
      mode: 'rw' as 'ro' | 'rw',
      enabled: true,
      addedAt: 1000,
    };
    const pt = new ProcessTreeStore({
      storePath: path.join(tmpRoot, 'state', 'process-tree.json'),
      draftsDir,
    });
    const coord = new WorkspaceCoordinator({
      timeMachine: tm,
      resolveGrant: (id) => (id === grant.id ? grant : null),
      getProtectedSnapshotIds: (id, extra = []) => {
        const set = new Set<string>(extra);
        for (const sid of pt.getProtectedSnapshotIdsByGrant().get(id) ?? []) set.add(sid);
        return [...set];
      },
      journalPath: path.join(tmpRoot, 'state', 'restore-journal.json'),
    });

    const snap1 = await coord.createSnapshot(grant.id, 'v1-clean');
    const node1 = pt.recordSealedCheckpoint(
      {
        checkpointId: 'cp_v1',
        seq: 1,
        timestamp: 1000,
        label: '初版方案 V1',
        trigger: 'baseline',
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: '/Volumes/My Shared Files/pitch-deck',
            snapshotId: snap1.snapshotId,
            fileCount: snap1.fileCount,
            method: snap1.method,
          },
        ],
        changedFileCount: 0,
      },
      { kind: 'sealed' },
    );

    // Marker node on branch A -> must be rejected honestly for fork_and_switch
    const markerA = pt.recordBookmark({ label: '灵感书签', seq: 2, sealOnNextSave: false });
    await assert.rejects(
      () =>
        executeProcessTreeBranchTransition({
          mode: 'fork_and_switch',
          nodeId: markerA.nodeId,
          processTree: pt,
          workspaceCoordinator: coord,
          timeMachine: tm,
          resolveGrant: (id) => (id === grant.id ? grant : null),
          inspectDirty: async () => ({
            status: 'clean',
            dirty: false,
            totalChanged: 0,
            changes: [],
            unknownGrants: [],
          }),
          capturePreSwitchCheckpoint: async () => {
            throw new Error('should not run');
          },
        }),
      /轻量书签/,
    );

    // Mutate workDir to V2 (unsaved on branch A)
    fs.writeFileSync(path.join(workDir, 'summary.md'), '# V2 Unsaved On Branch A\n', 'utf8');

    // 2a. Fail-closed on 'unknown' dirty scan -> MUST refuse transition without touching disk or tree!
    await assert.rejects(
      () =>
        executeProcessTreeBranchTransition({
          mode: 'fork_and_switch',
          nodeId: node1.nodeId,
          processTree: pt,
          workspaceCoordinator: coord,
          timeMachine: tm,
          resolveGrant: (id) => (id === grant.id ? grant : null),
          inspectDirty: async () => ({
            status: 'unknown',
            dirty: false,
            totalChanged: 0,
            changes: [],
            unknownGrants: [{ grantId: grant.id, mountName: grant.mountName, reason: 'scan_error' }],
          }),
          capturePreSwitchCheckpoint: async () => {
            throw new Error('should not capture on unknown');
          },
        }),
      /差异状态未知/,
    );
    assert.equal(pt.getPositions().liveBranchId, 'br_main');
    assert.equal(fs.readFileSync(path.join(workDir, 'summary.md'), 'utf8'), '# V2 Unsaved On Branch A\n');

    // 2b. Successful fork_and_switch from node1 while Branch A is dirty:
    //     auto-seals Branch A V2 first -> restores disk to V1 -> forks Branch B (materializeDraft: false -> 0 drafts/ copy!) -> activates Branch B!
    let autoSavedNodeId: string | null = null;
    const forkSwitchRes = await executeProcessTreeBranchTransition({
      mode: 'fork_and_switch',
      nodeId: node1.nodeId,
      label: '方案 B',
      instruction: '改用更精简的标题',
      processTree: pt,
      workspaceCoordinator: coord,
      timeMachine: tm,
      resolveGrant: (id) => (id === grant.id ? grant : null),
      inspectDirty: async () => ({
        status: 'dirty',
        dirty: true,
        totalChanged: 1,
        changes: [
          {
            mountName: grant.mountName,
            diff: { added: [], modified: ['summary.md'], deleted: [], skippedGit: true },
          },
        ],
        unknownGrants: [],
      }),
      capturePreSwitchCheckpoint: async (label, changedFileCount) => {
        const preSnap = await coord.createSnapshot(grant.id, label);
        const cp = {
          checkpointId: 'cp_autosave_a_v2',
          seq: 3,
          timestamp: 2000,
          label,
          trigger: 'pre_rewind' as const,
          sharedFolderSnapshots: [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/My Shared Files/pitch-deck',
              snapshotId: preSnap.snapshotId,
              fileCount: preSnap.fileCount,
              method: preSnap.method,
            },
          ],
          changedFileCount,
        };
        const savedNode = pt.recordSealedCheckpoint(cp, { kind: 'sealed' });
        autoSavedNodeId = savedNode.nodeId;
        return cp;
      },
    });

    assert.equal(forkSwitchRes.autoSavedPreviousBranch, true);
    assert.ok(autoSavedNodeId, 'Dirty work on Branch A MUST be auto-sealed before switching');
    assert.equal(forkSwitchRes.branch.status, 'active');
    assert.equal(pt.getBranch('br_main')?.status, 'saved', 'Previous main branch MUST transition to saved');
    assert.equal(pt.getPositions().liveBranchId, forkSwitchRes.branch.branchId);
    assert.equal(fs.readFileSync(path.join(workDir, 'summary.md'), 'utf8'), '# V1 Original\n');
    assert.equal(
      fs.existsSync(draftsDir),
      false,
      'fork_and_switch uses materializeDraft: false for 0 redundant drafts/ disk copy',
    );

    // 2c. Commit-first invariant: if WorkspaceCoordinator fails (grant switched RO -> skipped_only),
    //     liveBranchId MUST stay strictly on Branch B (NEVER activate Branch A prematurely!)
    grant.mode = 'ro';
    await assert.rejects(
      () =>
        executeProcessTreeBranchTransition({
          mode: 'switch_branch',
          branchId: 'br_main',
          nodeId: autoSavedNodeId!,
          processTree: pt,
          workspaceCoordinator: coord,
          timeMachine: tm,
          resolveGrant: (id) => (id === grant.id ? grant : null),
          inspectDirty: async () => ({
            status: 'clean',
            dirty: false,
            totalChanged: 0,
            changes: [],
            unknownGrants: [],
          }),
          capturePreSwitchCheckpoint: async () => {
            throw new Error('clean');
          },
        }),
      /不可恢复|skipped|只读/i,
    );
    assert.equal(
      pt.getPositions().liveBranchId,
      forkSwitchRes.branch.branchId,
      'Failed restore MUST NOT flip active branch in ProcessTreeStore',
    );
    grant.mode = 'rw';

    // 2d. Switch cleanly from Branch B back to saved Branch A -> restores Branch A's auto-saved V2 contents!
    const switchBackRes = await executeProcessTreeBranchTransition({
      mode: 'switch_branch',
      branchId: 'br_main',
      nodeId: autoSavedNodeId!,
      processTree: pt,
      workspaceCoordinator: coord,
      timeMachine: tm,
      resolveGrant: (id) => (id === grant.id ? grant : null),
      inspectDirty: async () => ({
        status: 'clean',
        dirty: false,
        totalChanged: 0,
        changes: [],
        unknownGrants: [],
      }),
      capturePreSwitchCheckpoint: async () => {
        throw new Error('clean');
      },
    });
    assert.equal(switchBackRes.branch.branchId, 'br_main');
    assert.equal(pt.getBranch('br_main')?.status, 'active');
    assert.equal(pt.getBranch(forkSwitchRes.branch.branchId)?.status, 'saved');
    assert.equal(
      fs.readFileSync(path.join(workDir, 'summary.md'), 'utf8'),
      '# V2 Unsaved On Branch A\n',
      'Switching back to Branch A MUST restore its auto-saved V2 contents intact',
    );

    // 3. Live execution of apps/batonpass/src/ui/glass.js inline Card-Based Process Tree UI (node:vm)
    const ptState = pt.toSanitizedState({
      workspaceGeneration: 4,
      controlOwner: 'Agent',
      steps: [
        {
          id: 's1',
          seq: 1,
          timestamp: 950,
          source: 'agent',
          kind: 'click',
          appName: 'Keynote',
          summary: '创建首页封面',
        },
        {
          id: 's2',
          seq: 3,
          timestamp: 1950,
          source: 'human',
          kind: 'file_change',
          appName: 'TextEdit',
          summary: '修改 summary.md 内容',
        },
      ],
    });
    const branchBNode = ptState.nodes.find((n) => n.branchId === forkSwitchRes.branch.branchId)!;
    assert.ok(branchBNode);

    const makeMockEl = (tag = 'div', id = '') => {
      const classes = new Set<string>();
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const attrs = new Map<string, string>();
      const styles: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {};
      styles.setProperty = (k: string, v: string) => {
        styles[k] = String(v);
      };
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        id,
        value: '',
        disabled: false,
        title: '',
        type: '',
        src: '',
        clientWidth: 1000,
        clientHeight: 620,
        scrollLeft: 0,
        scrollTop: 0,
        style: styles,
        dataset: {} as Record<string, string>,
        childNodes: [] as unknown[],
        classList: {
          add: (...names: string[]) => names.forEach((n) => classes.add(n)),
          remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
          toggle: (name: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(name)) classes.delete(name);
              else classes.add(name);
            } else if (force) {
              classes.add(name);
            } else {
              classes.delete(name);
            }
          },
          contains: (name: string) => classes.has(name),
        },
        set className(v: string) {
          classes.clear();
          for (const p of String(v).split(/\s+/).filter(Boolean)) classes.add(p);
        },
        get className() {
          return [...classes].join(' ');
        },
        setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => {
          attrs.delete(k);
          if (k === 'src') el.src = '';
        },
        getBoundingClientRect: () => ({ left: 100, bottom: 70, top: 40, right: 160 }),
        appendChild: (child: unknown) => {
          (el.childNodes as unknown[]).push(child);
          return child;
        },
        append: (...children: unknown[]) => {
          (el.childNodes as unknown[]).push(...children);
        },
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatch: async (ev: string, payload: unknown = {}) => {
          for (const fn of listeners.get(ev) ?? []) {
            await fn(payload);
          }
        },
      };
      let _text = '';
      Object.defineProperty(el, 'textContent', {
        get: () => _text,
        set: (v: string) => {
          _text = String(v);
          (el.childNodes as unknown[]).length = 0;
        },
      });
      return el;
    };

    const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
    const allGlassIds = [...glassHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
    const gEls = new Map<string, ReturnType<typeof makeMockEl>>();
    for (const id of allGlassIds) {
      gEls.set(id, makeMockEl('div', id));
    }

    let onGlassState: ((snap: unknown) => void) | null = null;
    const glassVmActions: string[] = [];
    const glassTreeCalls: Array<{ fn: string; args: unknown[] }> = [];
    const docListeners = new Map<string, Array<(ev: unknown) => void>>();

    const glassBridge = {
      vmAction: (act: string) => glassVmActions.push(act),
      openVmMoreMenu: () => {},
      selectSurface: () => {},
      onState: (cb: (s: unknown) => void) => {
        onGlassState = cb;
      },
      vmTreeCompareNodes: async (nodeId: string, target: string) => {
        glassTreeCalls.push({ fn: 'compare', args: [nodeId, target] });
        return {
          ok: true,
          diff: {
            fromNodeId: nodeId,
            toNodeId: target,
            comparedAt: 5000,
            totalAdded: 0,
            totalModified: 1,
            totalDeleted: 0,
            totalChanged: 1,
            folders: [
              {
                grantId: grant.id,
                mountName: grant.mountName,
                guestPath: '/Volumes/My Shared Files/pitch-deck',
                added: [],
                modified: ['summary.md'],
                deleted: [],
                skippedGit: true,
              },
            ],
          },
        };
      },
      vmTreeSelectViewNode: async (nodeId: string | null) => {
        glassTreeCalls.push({ fn: 'selectViewNode', args: [nodeId] });
        return { ok: true };
      },
      vmTreeForkAndSwitch: async (nodeId: string, opts: unknown) => {
        glassTreeCalls.push({ fn: 'forkAndSwitch', args: [nodeId, opts] });
        return { ok: true, branch: { label: '草稿分支 (C)' }, activeNode: { nodeId: 'node_c' } };
      },
      vmTreeSwitchBranch: async (branchId: string, opts: unknown) => {
        glassTreeCalls.push({ fn: 'switchBranch', args: [branchId, opts] });
        return { ok: true, branch: { label: '方案 B' }, activeNode: { nodeId: branchBNode.nodeId } };
      },
      vmTreeMarkHere: async () => {
        glassTreeCalls.push({ fn: 'markHere', args: [] });
        return { ok: true, node: { label: '阶段书签' } };
      },
      vmTreeToggleStar: async (nodeId: string) => {
        glassTreeCalls.push({ fn: 'toggleStar', args: [nodeId] });
        return { ok: true, node: { starred: true } };
      },
      vmTreeToggleReject: async (nodeId: string) => {
        glassTreeCalls.push({ fn: 'toggleReject', args: [nodeId] });
        return { ok: true, node: { rejected: true } };
      },
      vmTreeCreateCheckpoint: async () => ({ ok: true }),
      vmTreeSetRecording: async () => ({ ok: true }),
      vmTreeExportJsonl: async () => ({ ok: true, lineCount: 2 }),
      vmTreeAcknowledgeRecovery: async () => ({ ok: true }),
    };

    const glassJsSrc = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
    const mockBody = makeMockEl('body');
    vm.runInNewContext(glassJsSrc, {
      setTimeout,
      clearTimeout,
      document: {
        body: mockBody,
        activeElement: null,
        getElementById: (id: string) => gEls.get(id) ?? null,
        createElement: (tag: string) => makeMockEl(tag),
        createElementNS: (_ns: string, tag: string) => makeMockEl(tag),
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          const list = docListeners.get(ev) ?? [];
          list.push(fn);
          docListeners.set(ev, list);
        },
      },
      window: {
        __batonpassGlass: glassBridge,
        addEventListener: () => {},
      },
    });

    assert.ok(onGlassState, 'glass.js must register onState listener');
    onGlassState!({
      activeSurface: 'macos',
      state: 'Agent',
      epoch: 2,
      tabs: [],
      vm: {
        state: 'running',
        installed: true,
        hasSavedState: false,
        docked: true,
        humanTakeover: false,
        guestConnected: true,
        guestPermissions: { accessibility: true, screenRecording: true },
        activeFolderCount: 1,
        folderChangedCount: 0,
        processTreeOpen: true,
        processTree: ptState,
        processTreeNodeCount: ptState.nodes.length,
        processTreeBranchCount: ptState.branches.length,
        liveAction: {
          actionId: 'la1',
          phase: 'preview',
          kind: 'click',
          label: '点击「导出」',
          source: 'agent',
          cancellable: true,
          startedAt: 4000,
          updatedAt: 4000,
        },
      },
    });

    // Inline Process Tree stage is open, topbar button flipped to `← 返回桌面`, live card anchor synced
    assert.equal(
      (gEls.get('macos-tree-stage')!.classList as { contains: (c: string) => boolean }).contains('hidden'),
      false,
    );
    assert.equal(gEls.get('btn-macos-process-tree')!.textContent, '← 返回桌面');
    assert.match(String(gEls.get('tree-live-status-text')!.textContent), /主分支 \(A\).*预览/);

    // Visual cards & SVG curves rendered
    const cardsLayerChildren = gEls.get('tree-cards-layer')!.childNodes as Array<
      ReturnType<typeof makeMockEl>
    >;
    const cardEls = cardsLayerChildren.filter((el) =>
      (el.classList as { contains: (c: string) => boolean }).contains('tree-node-card'),
    );
    assert.equal(cardEls.length, ptState.nodes.length);
    assert.ok((gEls.get('tree-svg')!.childNodes as unknown[]).length >= 2);

    // Initially selected live head (autoSavedNodeId on br_main) -> single primary button is `⤢ 返回桌面继续工作`
    assert.equal(gEls.get('btn-tree-primary-action')!.textContent, '⤢ 返回桌面继续工作');

    // Hovering node1 card shows floating core-event popover with coreEventSummary & keyFiles
    const node1Card = cardEls.find(
      (c) => (c.dataset as Record<string, string>)?.nodeId === node1.nodeId,
    )!;
    assert.ok(node1Card);
    await (node1Card.dispatch as (ev: string) => Promise<void>)('mouseenter');
    assert.equal(
      (gEls.get('tree-hover-popover')!.classList as { contains: (c: string) => boolean }).contains('hidden'),
      false,
    );
    assert.ok(String(gEls.get('tree-hover-summary')!.textContent).length > 0);
    await (node1Card.dispatch as (ev: string) => Promise<void>)('mouseleave');
    assert.equal(
      (gEls.get('tree-hover-popover')!.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
    );

    // Clicking earlier sealed node1 on live branch -> auto-fetches diff & shows single primary button `🌿 从这里开新分支继续做`
    await (node1Card.dispatch as (ev: string) => Promise<void>)('click');
    await new Promise((r) => setImmediate(r));
    assert.ok(glassTreeCalls.some((c) => c.fn === 'compare' && c.args[0] === node1.nodeId));
    assert.match(String(gEls.get('tree-action-diff')!.textContent), /~ summary\.md/);
    assert.equal(gEls.get('btn-tree-primary-action')!.textContent, '🌿 从这里开新分支继续做');

    // Fill optional AI instruction & click primary button -> calls vmTreeForkAndSwitch(..., { instruction, returnToDesktop: true })
    gEls.get('tree-ai-instruction')!.value = '试试更简洁的方案';
    await (gEls.get('btn-tree-primary-action')!.dispatch as (ev: string) => Promise<void>)('click');
    assert.ok(
      glassTreeCalls.some(
        (c) =>
          c.fn === 'forkAndSwitch' &&
          c.args[0] === node1.nodeId &&
          (c.args[1] as { returnToDesktop?: boolean; instruction?: string })?.returnToDesktop === true &&
          (c.args[1] as { instruction?: string })?.instruction === '试试更简洁的方案',
      ),
    );

    // Clicking sealed node on saved Branch B -> single primary button switches to `▶ 切到这一支继续做` -> calls vmTreeSwitchBranch
    const latestCards = (
      gEls.get('tree-cards-layer')!.childNodes as Array<ReturnType<typeof makeMockEl>>
    ).filter((el) => (el.classList as { contains: (c: string) => boolean }).contains('tree-node-card'));
    const branchBCard = latestCards.find(
      (c) => (c.dataset as Record<string, string>)?.nodeId === branchBNode.nodeId,
    )!;
    assert.ok(branchBCard);
    await (branchBCard.dispatch as (ev: string) => Promise<void>)('click');
    await new Promise((r) => setImmediate(r));
    assert.equal(gEls.get('btn-tree-primary-action')!.textContent, '▶ 切到这一支继续做');
    await (gEls.get('btn-tree-primary-action')!.dispatch as (ev: string) => Promise<void>)('click');
    assert.ok(
      glassTreeCalls.some(
        (c) =>
          c.fn === 'switchBranch' &&
          c.args[0] === forkSwitchRes.branch.branchId &&
          (c.args[1] as { nodeId?: string; returnToDesktop?: boolean })?.nodeId === branchBNode.nodeId &&
          (c.args[1] as { returnToDesktop?: boolean })?.returnToDesktop === true,
      ),
    );

    // Clicking marker node -> honest message + `↪ 跳到最近可分叉节点`
    const cardsNow = (
      gEls.get('tree-cards-layer')!.childNodes as Array<ReturnType<typeof makeMockEl>>
    ).filter((el) => (el.classList as { contains: (c: string) => boolean }).contains('tree-node-card'));
    const markerCard = cardsNow.find(
      (c) => (c.dataset as Record<string, string>)?.nodeId === markerA.nodeId,
    )!;
    assert.ok(markerCard);
    await (markerCard.dispatch as (ev: string) => Promise<void>)('click');
    assert.equal(gEls.get('btn-tree-primary-action')!.textContent, '↪ 跳到最近可分叉节点');
    await (gEls.get('btn-tree-primary-action')!.dispatch as (ev: string) => Promise<void>)('click');
    assert.equal(gEls.get('btn-tree-primary-action')!.textContent, '🌿 从这里开新分支继续做');

    // Pressing Escape exits inline Process Tree cleanly
    for (const fn of docListeners.get('keydown') ?? []) {
      fn({ key: 'Escape' });
    }
    assert.ok(glassVmActions.includes('exit_process_tree'));
  } finally {
    tm.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 4. Structural & Security Invariants for Stage 5B-UX (compactCard RPC, fork_and_switch/switch_branch, 0 MCP exposure)
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  const glassPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'glass-preload.cts'),
    'utf8',
  );
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const tlJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.js'), 'utf8');

  assert.match(vmMgrSrc, /compactCard:\s*Boolean\(next\.compactCard\)/);
  assert.match(vmMgrSrc, /ev\.action === 'exit_process_tree'/);
  assert.match(vmMgrSrc, /case 'fork_and_switch':/);
  assert.match(vmMgrSrc, /case 'switch_branch':/);
  assert.match(vmMgrSrc, /case 'toggle_process_tree':/);
  assert.match(glassPreload, /action:\s*'fork_and_switch'/);
  assert.match(glassPreload, /action:\s*'switch_branch'/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(glassJs));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(tlJs));
  assert.ok(
    !/ProcessTreeStore|fork_and_switch|switch_branch|fork_branch|compare_nodes|select_view_node|toggle_star|toggle_reject|takeover_live/.test(
      seatMgrSrc,
    ),
    'SeatManager / MCP backend MUST have ZERO ProcessTreeStore or branch-switch IPC exposure',
  );
});

test('Stage 5B-UX2 (#321): decoupled host-local tree thumbnails (98304 cap, redaction, 0 MCP/JSONL leak) + strict two-column zero-occlusion Process Tree & 16:10 thumbnail cards', async () => {
  assert.equal(MAX_HOST_TREE_THUMBNAIL_B64, 98_304);

  // 1. captureHostTreeThumbnailWithDeps works even when passive trajectory recording is OFF (strictly decoupled)
  const valid80kB64 = 'A'.repeat(80_000);
  const oversized100kB64 = 'B'.repeat(100_000);

  let thumbsEnabled = true;
  let seatId = 'seat-inst-1';
  let wsRev = 7;

  const okShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => thumbsEnabled,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => seatId,
    getWorkspaceRevision: () => wsRev,
    getActiveApp: () => 'Keynote',
    observeGuestScreenshot: async () => ({
      activeApp: 'Keynote',
      focusedElement: { role: 'AXTextArea', isSecure: false },
      screenshot: { base64: valid80kB64, mimeType: 'image/jpeg', width: 320, height: 200 },
    }),
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.equal(okShot.thumbnailBase64, valid80kB64);
  assert.equal(okShot.privacyRedacted, undefined);

  // Rejects > 98,304 base64 payload safely
  const oversizedShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => true,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => seatId,
    getWorkspaceRevision: () => wsRev,
    getActiveApp: () => 'Keynote',
    observeGuestScreenshot: async () => ({
      activeApp: 'Keynote',
      focusedElement: { role: 'AXTextArea', isSecure: false },
      screenshot: { base64: oversized100kB64 },
    }),
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.equal(oversizedShot.thumbnailBase64, undefined);
  assert.equal(oversizedShot.privacyRedacted, undefined);

  // Fail-closed redaction on sensitive app (1Password) -> privacyRedacted: true, zero thumbnail
  const redactedShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => true,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => seatId,
    getWorkspaceRevision: () => wsRev,
    getActiveApp: () => '1Password',
    observeGuestScreenshot: async () => ({
      activeApp: '1Password',
      screenshot: { base64: valid80kB64 },
    }),
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.equal(redactedShot.thumbnailBase64, undefined);
  assert.equal(redactedShot.privacyRedacted, true);

  // Mid-flight seatInstanceId / workspaceRevision / toggle change discards capture cleanly
  const seatChangedShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => thumbsEnabled,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => seatId,
    getWorkspaceRevision: () => wsRev,
    getActiveApp: () => 'Keynote',
    observeGuestScreenshot: async () => {
      seatId = 'seat-inst-2';
      return { screenshot: { base64: valid80kB64 } };
    },
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.deepEqual(seatChangedShot, {});

  const revChangedShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => thumbsEnabled,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => seatId,
    getWorkspaceRevision: () => wsRev,
    getActiveApp: () => 'Keynote',
    observeGuestScreenshot: async () => {
      wsRev = 8;
      return { screenshot: { base64: valid80kB64 } };
    },
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.deepEqual(revChangedShot, {});

  thumbsEnabled = false;
  const disabledShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => thumbsEnabled,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => seatId,
    getWorkspaceRevision: () => wsRev,
    getActiveApp: () => 'Keynote',
    observeGuestScreenshot: async () => {
      throw new Error('must not call observeGuestScreenshot when treeThumbnailsEnabled is false');
    },
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.deepEqual(disabledShot, {});

  // 2. TrajectoryStore & ProcessTreeStore: 80k thumbnail stored locally, ZERO leak in MCP public summary or JSONL export
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batonpass-5bux2-'));
  try {
    const traj = new TrajectoryStore({
      storePath: path.join(tmpRoot, 'traj.json'),
      recordingEnabled: false,
    });
    const cp = traj.recordCheckpoint({
      label: '封面完成',
      trigger: 'manual',
      sharedFolderSnapshots: [],
      changedFileCount: 1,
      thumbnailBase64: valid80kB64,
    });
    assert.equal(cp.thumbnailBase64, valid80kB64);

    const publicSummary = JSON.stringify(traj.getPublicSummary());
    assert.ok(!publicSummary.includes('thumbnailBase64'), 'MCP public summary must NEVER include thumbnailBase64');
    assert.ok(!publicSummary.includes(valid80kB64.slice(0, 64)), 'MCP public summary must NEVER leak image bytes');

    const jsonl = traj.exportJsonl();
    assert.ok(!jsonl.includes('thumbnailBase64'), 'JSONL export must NEVER include thumbnailBase64');
    assert.ok(!jsonl.includes(valid80kB64.slice(0, 64)), 'JSONL export must NEVER leak image bytes');

    const pt = new ProcessTreeStore({ storePath: path.join(tmpRoot, 'pt.json') });
    const sealedNode = pt.recordSealedCheckpoint(cp, { kind: 'sealed' });
    assert.equal(sealedNode.thumbnailBase64, valid80kB64);

    const bmNode = pt.recordBookmark({ label: '书签节点', seq: 2 });
    pt.setNodeThumbnail(bmNode.nodeId, undefined, { privacyRedacted: true });
    assert.equal(pt.getNode(bmNode.nodeId)?.privacyRedacted, true);
    assert.equal(pt.getNode(bmNode.nodeId)?.thumbnailBase64, undefined);

    const ptState = pt.toSanitizedState({
      workspaceGeneration: 1,
      controlOwner: 'Agent',
      steps: [],
    });

    // 3. Live node:vm execution of glass.js verifying 16:10 thumbnail cards, right-column selected preview, and thumbnail toggle
    const makeMockEl = (tag = 'div', id = '') => {
      const classes = new Set<string>();
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const attrs = new Map<string, string>();
      const styles: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {};
      styles.setProperty = (k: string, v: string) => {
        styles[k] = String(v);
      };
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        id,
        value: '',
        disabled: false,
        title: '',
        type: '',
        src: '',
        alt: '',
        clientWidth: 1000,
        clientHeight: 620,
        scrollLeft: 0,
        scrollTop: 0,
        style: styles,
        dataset: {} as Record<string, string>,
        childNodes: [] as unknown[],
        classList: {
          add: (...names: string[]) => names.forEach((n) => classes.add(n)),
          remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
          toggle: (name: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(name)) classes.delete(name);
              else classes.add(name);
            } else if (force) {
              classes.add(name);
            } else {
              classes.delete(name);
            }
          },
          contains: (name: string) => classes.has(name),
        },
        set className(v: string) {
          classes.clear();
          for (const p of String(v).split(/\s+/).filter(Boolean)) classes.add(p);
        },
        get className() {
          return [...classes].join(' ');
        },
        setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => {
          attrs.delete(k);
          if (k === 'src') el.src = '';
        },
        getBoundingClientRect: () => ({ left: 100, bottom: 70, top: 40, right: 160 }),
        appendChild: (child: unknown) => {
          (el.childNodes as unknown[]).push(child);
          return child;
        },
        append: (...children: unknown[]) => {
          (el.childNodes as unknown[]).push(...children);
        },
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatch: async (ev: string, payload: unknown = {}) => {
          for (const fn of listeners.get(ev) ?? []) {
            await fn(payload);
          }
        },
      };
      let _text = '';
      Object.defineProperty(el, 'textContent', {
        get: () => _text,
        set: (v: string) => {
          _text = String(v);
          (el.childNodes as unknown[]).length = 0;
        },
      });
      return el;
    };

    const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
    const allGlassIds = [...glassHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
    const gEls = new Map<string, ReturnType<typeof makeMockEl>>();
    for (const id of allGlassIds) {
      gEls.set(id, makeMockEl('div', id));
    }

    let onGlassState: ((snap: unknown) => void) | null = null;
    const setThumbCalls: boolean[] = [];

    const glassJsSrc = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
    vm.runInNewContext(glassJsSrc, {
      setTimeout,
      clearTimeout,
      document: {
        body: makeMockEl('body'),
        activeElement: null,
        getElementById: (id: string) => gEls.get(id) ?? null,
        createElement: (tag: string) => makeMockEl(tag),
        createElementNS: (_ns: string, tag: string) => makeMockEl(tag),
        addEventListener: () => {},
      },
      window: {
        __batonpassGlass: {
          vmAction: () => {},
          openVmMoreMenu: () => {},
          selectSurface: () => {},
          onState: (cb: (s: unknown) => void) => {
            onGlassState = cb;
          },
          vmTreeSetThumbnails: async (enabled: boolean) => {
            setThumbCalls.push(enabled);
            return { ok: true, treeThumbnailsEnabled: enabled };
          },
          vmTreeSelectViewNode: async () => ({ ok: true }),
          vmTreeCompareNodes: async () => ({ ok: true, diff: { totalChanged: 0, folders: [] } }),
        },
        addEventListener: () => {},
      },
    });

    assert.ok(onGlassState);
    onGlassState!({
      activeSurface: 'macos',
      state: 'Agent',
      epoch: 1,
      tabs: [],
      vm: {
        state: 'running',
        installed: true,
        hasSavedState: false,
        docked: true,
        humanTakeover: false,
        guestConnected: true,
        guestPermissions: { accessibility: true, screenRecording: true },
        activeFolderCount: 0,
        folderChangedCount: 0,
        processTreeOpen: true,
        treeThumbnailsEnabled: true,
        processTree: ptState,
        processTreeNodeCount: ptState.nodes.length,
        processTreeBranchCount: ptState.branches.length,
      },
    });

    // Dynamic CSS vars for strict two-column alignment set on #macos-tree-stage
    const stageStyles = gEls.get('macos-tree-stage')!.style as Record<string, string>;
    assert.equal(stageStyles['--tree-live-card-w'], '280px');
    assert.equal(stageStyles['--tree-live-card-h'], '175px');

    // Collect rendered node cards
    const cardEls = (gEls.get('tree-cards-layer')!.childNodes as Array<ReturnType<typeof makeMockEl>>).filter(
      (el) => (el.classList as { contains: (c: string) => boolean }).contains('tree-node-card'),
    );
    assert.equal(cardEls.length, 2);

    // Helper to recursively find descendant elements by class
    const findByClass = (
      root: ReturnType<typeof makeMockEl>,
      cls: string,
    ): Array<ReturnType<typeof makeMockEl>> => {
      const out: Array<ReturnType<typeof makeMockEl>> = [];
      for (const ch of (root.childNodes as Array<ReturnType<typeof makeMockEl>>) ?? []) {
        if ((ch.classList as { contains: (c: string) => boolean })?.contains(cls)) out.push(ch);
        out.push(...findByClass(ch, cls));
      }
      return out;
    };

    const sealedCard = cardEls.find((c) => (c.dataset as Record<string, string>).nodeId === sealedNode.nodeId)!;
    const bmCard = cardEls.find((c) => (c.dataset as Record<string, string>).nodeId === bmNode.nodeId)!;
    assert.ok(sealedCard && bmCard);

    // 80k base64 thumbnail renders inside .tree-card-thumb with ZERO overlaid .tree-card-files-row!
    const sealedThumbs = findByClass(sealedCard, 'tree-card-thumb');
    assert.equal(sealedThumbs.length, 1);
    assert.equal(sealedThumbs[0]!.src, `data:image/jpeg;base64,${valid80kB64}`);
    assert.equal(findByClass(sealedCard, 'tree-card-files-row').length, 0);

    // Redacted bookmark card renders clean privacy placeholder (no img, no files overlay)
    assert.equal(findByClass(bmCard, 'tree-card-thumb').length, 0);
    const bmPlaceholders = findByClass(bmCard, 'tree-card-placeholder');
    assert.equal(bmPlaceholders.length, 1);
    assert.match(String(bmPlaceholders[0]!.textContent), /敏感画面已隐藏/);

    // Clicking sealedCard populates right-column #tree-selected-thumb-img for vertical live comparison!
    await (sealedCard.dispatch as (ev: string) => Promise<void>)('click');
    const previewImg = gEls.get('tree-selected-thumb-img')!;
    assert.equal(previewImg.src, `data:image/jpeg;base64,${valid80kB64}`);
    assert.equal((previewImg.classList as { contains: (c: string) => boolean }).contains('hidden'), false);
    assert.equal(
      (gEls.get('tree-selected-thumb-empty')!.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
    );

    // Clicking redacted bmCard hides #tree-selected-thumb-img and shows privacy notice
    await (bmCard.dispatch as (ev: string) => Promise<void>)('click');
    assert.equal((previewImg.classList as { contains: (c: string) => boolean }).contains('hidden'), true);
    assert.match(String(gEls.get('tree-selected-thumb-empty')!.textContent), /敏感画面已隐藏/);

    // Toggle #btn-tree-toggle-thumbs calls vmTreeSetThumbnails(false) & updates menu text
    const toggleBtn = gEls.get('btn-tree-toggle-thumbs')!;
    assert.equal(toggleBtn.textContent, '🖼 节点桌面缩略图：已开');
    await (toggleBtn.dispatch as (ev: string) => Promise<void>)('click');
    assert.deepEqual(setThumbCalls, [false]);
    assert.equal(toggleBtn.textContent, '🖼 节点桌面缩略图：已关');

    // Mouse-wheel zoom on #tree-graph-scroll scales #tree-graph-canvas and updates #btn-tree-zoom-reset
    const scrollEl = gEls.get('tree-graph-scroll')!;
    const canvasEl = gEls.get('tree-graph-canvas')!;
    const resetZoomBtn = gEls.get('btn-tree-zoom-reset')!;
    assert.equal(resetZoomBtn.textContent, '100%');
    let prevented = false;
    await (scrollEl.dispatch as (ev: string, payload?: unknown) => Promise<void>)('wheel', {
      deltaX: 0,
      deltaY: -120,
      ctrlKey: false,
      clientX: 200,
      clientY: 160,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.match(String((canvasEl.style as Record<string, string>).transform), /^scale\(1\./);
    assert.notEqual(resetZoomBtn.textContent, '100%');
    await (resetZoomBtn.dispatch as (ev: string) => Promise<void>)('click');
    assert.equal(resetZoomBtn.textContent, '100%');
    assert.equal((canvasEl.style as Record<string, string>).transform, '');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 4. Strict Two-Column Zero-Occlusion DOM/CSS & 98304 Cap & Security Invariants
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassCss = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.css'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const tlJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'timeline.js'), 'utf8');
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');

  assert.match(glassHtml, /id="tree-main-col"/);
  assert.match(glassHtml, /id="tree-live-col"/);
  assert.match(glassHtml, /id="tree-selected-preview"/);
  assert.match(glassHtml, /id="btn-tree-toggle-thumbs"/);
  assert.match(glassHtml, /id="tree-graph-zoom-stage"/);
  assert.match(glassHtml, /id="btn-tree-zoom-reset"/);
  assert.doesNotMatch(glassHtml, /tree-live-anchor/);
  assert.match(glassCss, /\.macos-tree-stage\s*\{[\s\S]*flex-direction:\s*row;/);
  assert.match(glassCss, /\.tree-live-col\s*\{[\s\S]*width:\s*calc\(var\(--tree-live-card-w,\s*280px\)\s*\+\s*33px\)/);
  assert.match(glassCss, /\.tree-node-card\s*\{[\s\S]*width:\s*196px;[\s\S]*height:\s*148px;/);
  assert.match(glassCss, /\.tree-card-preview\s*\{[\s\S]*height:\s*108px;/);
  assert.doesNotMatch(glassCss, /\.tree-live-anchor\b/);
  assert.doesNotMatch(glassCss, /\.tree-card-files-row\b/);
  assert.match(glassJs, /MAX_THUMBNAIL_B64\s*=\s*98304/);
  assert.match(tlJs, /MAX_THUMBNAIL_B64\s*=\s*98304/);
  assert.match(vmMgrSrc, /case 'set_tree_thumbnails':/);
  assert.match(vmMgrSrc, /captureHostTreeThumbnailAsync/);
  assert.doesNotMatch(vmMgrSrc, /attachAsyncThumbnailToTreeNode/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(glassJs));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(tlJs));
  assert.ok(
    !/set_tree_thumbnails|captureHostTreeThumbnail|attachAsyncThumbnailToTreeNode/.test(seatMgrSrc),
    'SeatManager / MCP backend must have ZERO thumbnail-toggle or host thumbnail capture exposure',
  );
});

test('Stage 6A (#326): NDJSON 17-method guest_call/guest_cancel whitelist, live baton-ask.js + Glass ask/relay pills, non-intrusive showInactive card & zero MCP expansion', async () => {
  // 1. parseVmHostNdjsonLine accepts all 17 whitelisted bp.* methods & guest_cancel, rejects unknown/host methods
  const expected17 = [
    'bp.ping',
    'bp.status',
    'bp.context',
    'bp.observe',
    'bp.act',
    'bp.exec',
    'bp.ack',
    'bp.ask',
    'bp.need_human',
    'bp.tree',
    'bp.milestone',
    'bp.relay.create',
    'bp.relay.list',
    'bp.relay.inspect',
    'bp.relay.claim',
    'bp.relay.complete',
    'bp.relay.cancel',
  ];
  for (const method of expected17) {
    const parsed = parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'guest_call',
        connId: 3,
        guestReqId: `req_${method}`,
        method,
        params: { ok: 1 },
        agent: { agentId: 'dsh-1', harness: 'dsh', model: 'deepseek-4-flash' },
      }),
    );
    assert.ok(parsed && parsed.event === 'guest_call', `Must parse whitelisted ${method}`);
    assert.equal(parsed.method, method);
    assert.equal(parsed.connId, 3);
    assert.equal(parsed.agent?.harness, 'dsh');
  }

  for (const forbidden of ['vm.stop', 'bp.switch_branch', 'bp.delete_branch', 'host.eval', '']) {
    const rejected = parseVmHostNdjsonLine(
      JSON.stringify({ event: 'guest_call', connId: 1, guestReqId: 'r1', method: forbidden, params: {} }),
    );
    assert.equal(rejected, null, `Must reject non-whitelisted guest_call method "${forbidden}"`);
  }
  assert.equal(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'guest_call', connId: 0, guestReqId: 'r1', method: 'bp.ping' })),
    null,
  );
  assert.equal(
    parseVmHostNdjsonLine(JSON.stringify({ event: 'guest_call', connId: 1, guestReqId: 'bad\nid', method: 'bp.ping' })),
    null,
  );

  const parsedCancel = parseVmHostNdjsonLine(
    JSON.stringify({ event: 'guest_cancel', connId: 4, guestReqId: 'req_cancel_1' }),
  );
  assert.deepEqual(parsedCancel, { event: 'guest_cancel', connId: 4, guestReqId: 'req_cancel_1' });

  // 2. Live node:vm execution of baton-ask.js (choice card, raster PNG preview, SVG rejection, custom text, takeover, need_human, 0 innerHTML)
  const makeMockEl = (tag = 'div', id = '') => {
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const attrs = new Map<string, string>();
    const styles: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {};
    styles.setProperty = (k: string, v: string) => {
      styles[k] = String(v);
    };
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id,
      value: '',
      disabled: false,
      title: '',
      type: '',
      src: '',
      alt: '',
      clientWidth: 1000,
      clientHeight: 620,
      scrollLeft: 0,
      scrollTop: 0,
      style: styles,
      dataset: {} as Record<string, string>,
      childNodes: [] as unknown[],
      classList: {
        add: (...names: string[]) => names.forEach((n) => classes.add(n)),
        remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
        toggle: (name: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        contains: (name: string) => classes.has(name),
      },
      set className(v: string) {
        classes.clear();
        for (const p of String(v).split(/\s+/).filter(Boolean)) classes.add(p);
      },
      get className() {
        return [...classes].join(' ');
      },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => {
        attrs.delete(k);
        if (k === 'src') el.src = '';
      },
      getBoundingClientRect: () => ({ left: 100, bottom: 70, top: 40, right: 160 }),
      appendChild: (child: unknown) => {
        (el.childNodes as unknown[]).push(child);
        return child;
      },
      append: (...children: unknown[]) => {
        (el.childNodes as unknown[]).push(...children);
      },
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      dispatch: async (ev: string, payload: unknown = {}) => {
        for (const fn of listeners.get(ev) ?? []) {
          await fn(payload);
        }
      },
    };
    let _text = '';
    Object.defineProperty(el, 'textContent', {
      get: () => _text,
      set: (v: string) => {
        _text = String(v);
        (el.childNodes as unknown[]).length = 0;
      },
    });
    return el;
  };

  const askHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'baton-ask.html'), 'utf8');
  const askJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'baton-ask.js'), 'utf8');
  const askEls = new Map<string, ReturnType<typeof makeMockEl>>();
  for (const m of askHtml.matchAll(/\bid="([^"]+)"/g)) {
    askEls.set(m[1]!, makeMockEl('div', m[1]!));
  }
  const askDecisions: unknown[] = [];
  let onAskState: ((payload: unknown) => void) | null = null;
  let askReadyCalled = false;
  const activeIntervals = new Set<ReturnType<typeof setInterval>>();

  vm.runInNewContext(askJs, {
    Date,
    setInterval: (fn: () => void, ms: number) => {
      const id = setInterval(fn, ms);
      id.unref?.();
      activeIntervals.add(id);
      return id;
    },
    clearInterval: (id: ReturnType<typeof setInterval>) => {
      activeIntervals.delete(id);
      clearInterval(id);
    },
    document: {
      getElementById: (id: string) => askEls.get(id) ?? null,
      createElement: (tag: string) => makeMockEl(tag),
    },
    window: {
      __batonpassAsk: {
        decide: (d: unknown) => askDecisions.push(JSON.parse(JSON.stringify(d))),
        ready: () => {
          askReadyCalled = true;
        },
        onState: (cb: (p: unknown) => void) => {
          onAskState = cb;
        },
      },
    },
  });

  try {
    assert.equal(askReadyCalled, true);
    assert.ok(onAskState);

    // Choice card with valid PNG preview + disallowed SVG preview (must be skipped!)
    onAskState!({
      queuedCount: 2,
      ask: {
        askId: 'ask_1',
        guestReqId: 'greq_1',
        kind: 'choice',
        question: '是否使用极简风配色？',
        detail: '已准备好两套预览图',
        options: [
          { id: 'opt_1', label: '方案 A（极简深蓝）', description: '高对比度' },
          { id: 'opt_2', label: '方案 B（暖白）' },
        ],
        allowCustomText: true,
        previews: [
          { label: '方案 A', mimeType: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUg==' },
          { label: 'evil', mimeType: 'image/svg+xml', base64: 'PHN2Zz48L3N2Zz4=' },
        ],
        agent: { agentId: 'dsh-1', harness: 'dsh', model: 'deepseek-4-flash' },
        timeoutMs: 300_000,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        trustedUiNonce: 'nonce-111',
      },
    });

    assert.equal(askEls.get('ask-agent-pill')!.textContent, '🤖 dsh · deepseek-4-flash');
    assert.equal(askEls.get('ask-queue-pill')!.textContent, '+2 排队');
    assert.equal((askEls.get('ask-previews')!.childNodes as unknown[]).length, 1, 'SVG preview must be stripped');
    const optBtns = askEls.get('ask-options')!.childNodes as Array<ReturnType<typeof makeMockEl>>;
    assert.equal(optBtns.length, 2);

    // Click option 1 (second click is guarded against double submit)
    await (optBtns[0]!.dispatch as (ev: string) => Promise<void>)('click');
    await (optBtns[1]!.dispatch as (ev: string) => Promise<void>)('click');
    assert.equal(askDecisions.length, 1);
    assert.deepEqual(askDecisions[0], {
      askId: 'ask_1',
      trustedUiNonce: 'nonce-111',
      status: 'answered',
      selectedOptionId: 'opt_1',
    });

    // Second choice card -> custom text submission
    onAskState!({
      queuedCount: 0,
      ask: {
        askId: 'ask_2',
        guestReqId: 'greq_2',
        kind: 'choice',
        question: '补充说明？',
        options: [],
        allowCustomText: true,
        previews: [],
        timeoutMs: 300_000,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        trustedUiNonce: 'nonce-222',
      },
    });
    askEls.get('ask-custom-input')!.value = '  标题改短一点  ';
    await (askEls.get('ask-custom-form')!.dispatch as (ev: string, p?: unknown) => Promise<void>)('submit', {
      preventDefault: () => {},
    });
    assert.deepEqual(askDecisions[1], {
      askId: 'ask_2',
      trustedUiNonce: 'nonce-222',
      status: 'answered',
      customText: '标题改短一点',
    });

    // Third card: need_human -> hides options & custom form, flips button to `✋ 立即接管`
    onAskState!({
      queuedCount: 0,
      ask: {
        askId: 'ask_3',
        guestReqId: 'greq_3',
        kind: 'need_human',
        question: '请手动完成 2FA 验证',
        options: [],
        allowCustomText: true,
        previews: [],
        timeoutMs: 600_000,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        trustedUiNonce: 'nonce-333',
      },
    });
    assert.equal(askEls.get('btn-ask-takeover')!.textContent, '✋ 立即接管');
    assert.equal(askEls.get('btn-ask-decline')!.textContent, '暂不接管');
    assert.equal(
      (askEls.get('ask-custom-form')!.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
    );
    await (askEls.get('btn-ask-takeover')!.dispatch as (ev: string) => Promise<void>)('click');
    assert.deepEqual(askDecisions[2], {
      askId: 'ask_3',
      trustedUiNonce: 'nonce-333',
      status: 'takeover',
    });
  } finally {
    for (const id of activeIntervals) clearInterval(id);
  }

  // 3. Live glass.js test: bottom Ask pill (`focus_active_ask`) & lightweight Relay pill render without adding topbar buttons
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const gEls = new Map<string, ReturnType<typeof makeMockEl>>();
  for (const m of glassHtml.matchAll(/\bid="([^"]+)"/g)) {
    gEls.set(m[1]!, makeMockEl('div', m[1]!));
  }
  const vmActions: string[] = [];
  let onGlassState: ((s: unknown) => void) | null = null;
  vm.runInNewContext(glassJs, {
    setTimeout,
    clearTimeout,
    document: {
      body: makeMockEl('body'),
      activeElement: null,
      getElementById: (id: string) => gEls.get(id) ?? null,
      createElement: (tag: string) => makeMockEl(tag),
      createElementNS: (_ns: string, tag: string) => makeMockEl(tag),
      addEventListener: () => {},
    },
    window: {
      __batonpassGlass: {
        vmAction: (act: string) => vmActions.push(act),
        openVmMoreMenu: () => {},
        selectSurface: () => {},
        onState: (cb: (s: unknown) => void) => {
          onGlassState = cb;
        },
      },
      addEventListener: () => {},
    },
  });
  onGlassState!({
    activeSurface: 'macos',
    state: 'Agent',
    epoch: 1,
    tabs: [],
    vm: {
      state: 'running',
      installed: true,
      hasSavedState: false,
      docked: true,
      humanTakeover: false,
      guestConnected: true,
      guestPermissions: { accessibility: true, screenRecording: true },
      activeFolderCount: 0,
      folderChangedCount: 0,
      pendingAskCount: 2,
      activeAskSummary: { askId: 'ask_1', kind: 'choice', question: '选风格', agentLabel: 'dsh' },
      openRelayCount: 1,
      claimedRelayCount: 0,
    },
  });
  const askPill = gEls.get('btn-guide-active-ask')!;
  assert.equal((askPill.classList as { contains: (c: string) => boolean }).contains('hidden'), false);
  assert.equal(askPill.textContent, '💬 待回复 (2)');
  await (askPill.dispatch as (ev: string) => Promise<void>)('click');
  assert.ok(vmActions.includes('focus_active_ask'));
  assert.equal(gEls.get('macos-relay-pill')!.textContent, '🤝 1 交棒');

  // 4. Structural & security invariants across protocol-scheme, baton-ask-card, vm-manager, and seat-manager
  const protoSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'protocol-scheme.ts'), 'utf8');
  const askCardSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'baton-ask-card.ts'), 'utf8');
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');

  for (const asset of ['/baton-ask.html', '/baton-ask.css', '/baton-ask.js']) {
    assert.ok(protoSrc.includes(`'${asset}'`), `protocol-scheme.ts ALLOWED_FILES missing ${asset}`);
  }
  assert.match(askCardSrc, /win\.showInactive\(\)/);
  assert.match(askCardSrc, /setAlwaysOnTop\(true,\s*'modal-panel'\)/);
  assert.match(askCardSrc, /timingSafeEqual/);
  assert.match(askCardSrc, /sandbox:\s*true/);
  assert.match(askCardSrc, /baton-ask-preload\.cjs/);
  assert.match(vmMgrSrc, /ev\.event === 'guest_call'/);
  assert.match(vmMgrSrc, /ev\.event === 'guest_cancel'/);
  assert.match(vmMgrSrc, /'vm\.guest_call_reply'/);
  assert.match(vmMgrSrc, /guestCallRouter\.cancelAll/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(askJs));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(glassJs));
  assert.ok(
    !/BatonAskManager|BatonRelayStore|VmGuestCallRouter|vm\.guest_call_reply|batonpass:ask:/.test(
      seatMgrSrc,
    ),
    'SeatManager / MCP backend must have ZERO BatonAsk / Relay / reverse-RPC exposure',
  );
});

test('Stage 6B (#332): Codex P0-1 strict fail_all & partial-save/tree-IO recovery_required, P1-1 non-tip fork enforcement, P1-6 unknown-focus thumbnail redaction, virtual audio/mic config & NSMicrophoneUsageDescription', async () => {
  // 1. Codex P0-1 Appendix B: readOnlyB -> fail_all refuses partial restore; partialSave -> rejected; treeIO -> latches recovery_required; P1-1 -> non-tip switch_branch rejected!
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-stage6b-codex-'));
  fs.chmodSync(tmpRoot, 0o700);
  const fakeHome = path.join(tmpRoot, 'home');
  const dirA = path.join(fakeHome, 'Work', 'A');
  const dirB = path.join(fakeHome, 'Work', 'B');
  const tm = new ApfsFolderTimeMachine({
    snapshotsDir: path.join(tmpRoot, 'snaps'),
    homeDir: fakeHome,
  });
  try {
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'demo.txt'), 'A1', 'utf8');
    fs.writeFileSync(path.join(dirB, 'demo.txt'), 'B1', 'utf8');

    const grants = new Map<
      string,
      { id: string; hostPath: string; mountName: string; mode: 'ro' | 'rw'; enabled: boolean; addedAt: number }
    >([
      ['A', { id: 'A', hostPath: dirA, mountName: 'A', mode: 'rw', enabled: true, addedAt: 1000 }],
      ['B', { id: 'B', hostPath: dirB, mountName: 'B', mode: 'rw', enabled: true, addedAt: 1000 }],
    ]);
    const resolveGrant = (id: string) => grants.get(id) ?? null;
    const ptPath = path.join(tmpRoot, 'state', 'process-tree.json');
    const journalPath = path.join(tmpRoot, 'state', 'restore-journal.json');
    const pt = new ProcessTreeStore({ storePath: ptPath, draftsDir: path.join(tmpRoot, 'drafts') });
    const coord = new WorkspaceCoordinator({
      timeMachine: tm,
      resolveGrant,
      journalPath,
      getProtectedSnapshotIds: (id, extra = []) => [
        ...new Set([...extra, ...(pt.getProtectedSnapshotIdsByGrant().get(id) ?? [])]),
      ],
    });

    async function sealBoth(seq: number, label: string, kind: 'sealed' | 'partial' = 'sealed', ids = ['A', 'B']) {
      const refs = [];
      for (const id of ids) {
        const s = await coord.createSnapshot(id, label);
        refs.push({
          grantId: id,
          mountName: id,
          guestPath: `/Volumes/My Shared Files/${id}`,
          snapshotId: s.snapshotId,
          fileCount: s.fileCount,
          method: s.method,
        });
      }
      const cp = {
        checkpointId: `cp_v${seq}`,
        seq,
        label,
        trigger: 'manual' as const,
        timestamp: 1000 * seq,
        sharedFolderSnapshots: refs,
        changedFileCount: ids.length,
      };
      return { cp, node: pt.recordSealedCheckpoint(cp, { kind }) };
    }

    const { node: nodeV1 } = await sealBoth(1, 'V1');
    fs.writeFileSync(path.join(dirA, 'demo.txt'), 'A2', 'utf8');
    fs.writeFileSync(path.join(dirB, 'demo.txt'), 'B2', 'utf8');
    await sealBoth(2, 'V2');

    // 1a. readOnlyB -> fail_all MUST refuse transition without modifying A or activating V1!
    grants.get('B')!.mode = 'ro';
    await assert.rejects(
      () =>
        executeProcessTreeBranchTransition({
          mode: 'fork_and_switch',
          nodeId: nodeV1.nodeId,
          processTree: pt,
          workspaceCoordinator: coord,
          timeMachine: tm,
          resolveGrant,
          getActiveRwGrantIds: () => ['A'],
          inspectDirty: async () => ({
            status: 'clean',
            dirty: false,
            totalChanged: 0,
            changes: [],
            unknownGrants: [],
          }),
          capturePreSwitchCheckpoint: async () => {
            throw new Error('should not run when clean');
          },
        }),
      /只读|不可恢复|部分|撤销|fail_all/i,
    );
    assert.equal(fs.readFileSync(path.join(dirA, 'demo.txt'), 'utf8'), 'A2', 'A MUST remain untouched on fail_all');
    assert.equal(fs.readFileSync(path.join(dirB, 'demo.txt'), 'utf8'), 'B2', 'B MUST remain untouched on fail_all');
    assert.equal(pt.getPositions().liveBranchId, 'br_main');
    grants.get('B')!.mode = 'rw';

    // 1b. partialSave -> pre-switch auto-save returning a 'partial' node MUST be rejected fail-closed!
    await assert.rejects(
      () =>
        executeProcessTreeBranchTransition({
          mode: 'fork_and_switch',
          nodeId: nodeV1.nodeId,
          processTree: pt,
          workspaceCoordinator: coord,
          timeMachine: tm,
          resolveGrant,
          getActiveRwGrantIds: () => ['A', 'B'],
          inspectDirty: async () => ({
            status: 'dirty',
            dirty: true,
            totalChanged: 2,
            changes: [],
            unknownGrants: [],
          }),
          capturePreSwitchCheckpoint: async () => (await sealBoth(3, 'partial-save', 'partial', ['A'])).cp,
        }),
      /未能完整封存|partial|不完整/i,
    );
    assert.equal(fs.readFileSync(path.join(dirA, 'demo.txt'), 'utf8'), 'A2', 'Disk must stay untouched after partial auto-save rejection');

    // 1c. P1-1: switch_branch targeting non-tip historical node (nodeV1 on br_main whose tip is V2/V3) MUST be rejected!
    await assert.rejects(
      () =>
        executeProcessTreeBranchTransition({
          mode: 'switch_branch',
          branchId: 'br_main',
          nodeId: nodeV1.nodeId,
          processTree: pt,
          workspaceCoordinator: coord,
          timeMachine: tm,
          resolveGrant,
          inspectDirty: async () => ({
            status: 'clean',
            dirty: false,
            totalChanged: 0,
            changes: [],
            unknownGrants: [],
          }),
          capturePreSwitchCheckpoint: async () => {
            throw new Error('clean');
          },
        }),
      /非末端|新分支|fork/i,
    );

    // 1d. treeIO failure AFTER disk restore commit MUST latch persistent recovery_required!
    const origFork = pt.forkBranchFromNode.bind(pt);
    pt.forkBranchFromNode = () => {
      throw new Error('simulated tree io failure');
    };
    await assert.rejects(
      () =>
        executeProcessTreeBranchTransition({
          mode: 'fork_and_switch',
          nodeId: nodeV1.nodeId,
          processTree: pt,
          workspaceCoordinator: coord,
          timeMachine: tm,
          resolveGrant,
          getActiveRwGrantIds: () => ['A', 'B'],
          inspectDirty: async () => ({
            status: 'clean',
            dirty: false,
            totalChanged: 0,
            changes: [],
            unknownGrants: [],
          }),
          capturePreSwitchCheckpoint: async () => {
            throw new Error('clean');
          },
        }),
      /simulated tree io failure|待恢复/i,
    );
    pt.forkBranchFromNode = origFork;
    assert.equal(coord.isRecoveryRequired(), true, 'Tree write failure after disk commit MUST latch recovery_required');
    const reloadedCoord = new WorkspaceCoordinator({ timeMachine: tm, resolveGrant, journalPath });
    assert.equal(reloadedCoord.isRecoveryRequired(), true, 'recovery_required MUST persist across restart');

    // 2. Codex P1-6 / Appendix D: unknown focus (focusedElement: null) & non-Agent controlOwner MUST redact thumbnails fail-closed!
    const unknownFocusShot = await captureHostTreeThumbnailWithDeps({
      treeThumbnailsEnabled: () => true,
      isShuttingDown: () => false,
      isVmRunning: () => true,
      isGuestScreenReady: () => true,
      getSeatInstanceId: () => 'seat-1',
      getWorkspaceRevision: () => 1,
      getControlOwner: () => 'Agent',
      getActiveApp: () => 'Keynote',
      observeGuestScreenshot: async () => ({
        screenshot: { base64: 'AAAA' },
        focusedElement: null,
        privacyRedacted: false,
      }),
      shouldRedact: shouldRedactCheckpointThumbnail,
    });
    assert.equal(unknownFocusShot.thumbnailBase64, undefined, 'Unknown focus MUST NOT store thumbnail');
    assert.equal(unknownFocusShot.privacyRedacted, true);

    const humanOwnerShot = await captureHostTreeThumbnailWithDeps({
      treeThumbnailsEnabled: () => true,
      isShuttingDown: () => false,
      isVmRunning: () => true,
      isGuestScreenReady: () => true,
      getSeatInstanceId: () => 'seat-1',
      getControlOwner: () => 'Human',
      getActiveApp: () => 'Keynote',
      observeGuestScreenshot: async () => ({
        screenshot: { base64: 'AAAA' },
        focusedElement: { role: 'AXTextArea', isSecure: false },
      }),
      shouldRedact: shouldRedactCheckpointThumbnail,
    });
    assert.equal(humanOwnerShot.thumbnailBase64, undefined);
    assert.equal(humanOwnerShot.privacyRedacted, true);

    // 3. Virtual Audio & Controlled Microphone config persistence, NDJSON parsing, menu & Info.plist
    const bundleDir = path.join(tmpRoot, 'vm-bundle');
    fs.mkdirSync(bundleDir, { recursive: true });
    for (const f of ['HardwareModel.data', 'MachineIdentifier.data', 'AuxiliaryStorage.img', 'disk.img']) {
      fs.writeFileSync(path.join(bundleDir, f), 'ok');
    }
    fs.writeFileSync(
      path.join(bundleDir, 'vm-config.json'),
      JSON.stringify({
        vmId: 'default-macos',
        name: 'Test VM',
        cpuCount: 4,
        memoryBytes: 6 * 1024 ** 3,
        diskSizeBytes: 64 * 1024 ** 3,
        macosVersion: '26.6.2',
      }),
      { mode: 0o600 },
    );
    const defaultDisk = inspectVmBundleOnDisk(bundleDir);
    assert.equal(defaultDisk.installed, true);
    assert.equal(defaultDisk.audioOutputEnabled, true, 'Speaker output defaults to true');
    assert.equal(defaultDisk.microphoneEnabled, false, 'Microphone defaults to false (privacy opt-in)');

    updateVmBundleConfigOnDisk(bundleDir, { audioOutputEnabled: true, microphoneEnabled: true });
    const updatedDisk = inspectVmBundleOnDisk(bundleDir);
    assert.equal(updatedDisk.microphoneEnabled, true);

    const readyWithAudio = parseVmHostNdjsonLine(
      JSON.stringify({
        event: 'ready',
        audioOutputEnabled: true,
        microphoneEnabled: true,
        micPermission: 'authorized',
      }),
    );
    assert.ok(readyWithAudio && readyWithAudio.event === 'vm_ready');
    assert.equal(readyWithAudio.microphoneEnabled, true);
    assert.equal(readyWithAudio.micPermission, 'authorized');

    for (const m of ['bp.ask_submit', 'bp.ask_status', 'bp.ask_cancel']) {
      const parsed = parseVmHostNdjsonLine(
        JSON.stringify({ event: 'guest_call', connId: 2, guestReqId: `r_${m}`, method: m, params: {} }),
      );
      assert.ok(parsed && parsed.event === 'guest_call' && parsed.method === m);
    }

    const moreItems = buildVmMoreMenuItems({
      state: 'running',
      docked: true,
      guestConnected: true,
      guestPermsReady: true,
      spatialTool: 'none',
      spatialFenceCount: 0,
      spatialDirectiveCount: 0,
      membraneDropCount: 0,
      activeFolderCount: 1,
      folderChangedCount: 0,
      microphoneEnabled: true,
      micPermission: 'authorized',
    });
    assert.ok(
      moreItems.some((item) => item.type === 'checkbox' && item.action === 'toggle_microphone' && item.checked === true),
      '⋯ menu must expose virtual microphone checkbox',
    );
  } finally {
    tm.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 4. Structural & UI invariants: Info.plist NSMicrophoneUsageDescription, Glass mic pill, baton-ask drift banner, zero raw HTML
  const installAppSrc = fs.readFileSync(path.join(appRoot, 'scripts', 'install-macos-app.mjs'), 'utf8');
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const studioHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.html'), 'utf8');
  const askHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'baton-ask.html'), 'utf8');
  const askJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'baton-ask.js'), 'utf8');
  const studioJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.js'), 'utf8');
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');

  assert.match(installAppSrc, /NSMicrophoneUsageDescription/);
  assert.match(glassHtml, /id="macos-mic-pill"/);
  assert.match(studioHtml, /id="cfg-audio-output"/);
  assert.match(studioHtml, /id="cfg-mic-enabled"/);
  assert.match(askHtml, /id="ask-drift-banner"/);
  assert.match(vmMgrSrc, /systemPreferences\.askForMediaAccess\('microphone'\)/);
  assert.match(vmMgrSrc, /'--enable-mic'/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(askJs));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(studioJs));
});

test('M0-1 + M0-2 + M0-5 (#342): thumbnails default OFF + fast Takeover->Handoff stale frame rejection, honest handoff write-failure UI, reserved system mount stripping + realpath Inbox check, SECURITY.md sync', async () => {
  // 1. M0-1: Default OFF + fast Takeover->Handoff floorEpoch & thumbnailGeneration race guards
  let observeCalls = 0;
  const defaultOffShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => false,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => 'seat-m01',
    getWorkspaceRevision: () => 1,
    getControlOwner: () => 'Agent',
    getFloorEpoch: () => 1,
    getThumbnailGeneration: () => 0,
    getActiveApp: () => 'Keynote',
    observeGuestScreenshot: async () => {
      observeCalls += 1;
      return {
        focusedElement: { role: 'AXTextArea', isSecure: false },
        screenshot: { base64: 'AAAA' },
      };
    },
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.deepEqual(defaultOffShot, {});
  assert.equal(observeCalls, 0, 'Default-OFF thumbnails MUST NOT invoke screenshot capture');

  // Rapid Takeover -> Handoff mid-flight: both start and end have controlOwner === 'Agent',
  // yet floorEpoch advanced (1 -> 2 -> 3 -> 4) -> stale frame MUST be discarded!
  let controlOwner = 'Agent';
  let floorEpoch = 1;
  const rapidTakeoverHandoffShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => true,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => 'seat-m01',
    getWorkspaceRevision: () => 1,
    getControlOwner: () => controlOwner,
    getFloorEpoch: () => floorEpoch,
    getThumbnailGeneration: () => 1,
    getActiveApp: () => 'Keynote',
    observeGuestScreenshot: async () => {
      controlOwner = 'Human';
      floorEpoch = 2;
      controlOwner = 'Reconciling';
      floorEpoch = 3;
      controlOwner = 'Agent';
      floorEpoch = 4;
      return {
        focusedElement: { role: 'AXTextArea', isSecure: false },
        screenshot: { base64: 'STALE_FRAME_B64' },
      };
    },
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.equal(controlOwner, 'Agent', 'Endpoint still shows Agent after rapid Takeover->Handoff');
  assert.deepEqual(
    rapidTakeoverHandoffShot,
    {},
    'M0-1: In-flight frame across rapid Takeover->Handoff MUST be rejected via floorEpoch check',
  );

  // Mid-flight thumbnail toggle OFF -> ON bumps thumbnailGeneration -> stale frame rejected!
  let thumbGen = 1;
  const toggleBounceShot = await captureHostTreeThumbnailWithDeps({
    treeThumbnailsEnabled: () => true,
    isShuttingDown: () => false,
    isVmRunning: () => true,
    isGuestScreenReady: () => true,
    getSeatInstanceId: () => 'seat-m01',
    getWorkspaceRevision: () => 1,
    getControlOwner: () => 'Agent',
    getFloorEpoch: () => 4,
    getThumbnailGeneration: () => thumbGen,
    getActiveApp: () => 'Keynote',
    observeGuestScreenshot: async () => {
      thumbGen = 3;
      return {
        focusedElement: { role: 'AXTextArea', isSecure: false },
        screenshot: { base64: 'TOGGLED_STALE_B64' },
      };
    },
    shouldRedact: shouldRedactCheckpointThumbnail,
  });
  assert.deepEqual(
    toggleBounceShot,
    {},
    'M0-1: In-flight frame across toggle OFF->ON MUST be rejected via thumbnailGeneration check',
  );

  // 2. M0-1 & M0-2 Live glass.js: undefined treeThumbnailsEnabled defaults to OFF & clicking enables it;
  //    handoffRecordWriteFailed displays explicit "这次修改未写入交接记录" notice!
  const makeMockEl = (tag = 'div', id = '') => {
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const styles: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {};
    styles.setProperty = (k: string, v: string) => {
      styles[k] = String(v);
    };
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id,
      value: '',
      disabled: false,
      title: '',
      type: '',
      src: '',
      alt: '',
      clientWidth: 1000,
      clientHeight: 620,
      scrollLeft: 0,
      scrollTop: 0,
      style: styles,
      dataset: {} as Record<string, string>,
      childNodes: [] as unknown[],
      classList: {
        add: (...names: string[]) => names.forEach((n) => classes.add(n)),
        remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
        toggle: (name: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        contains: (name: string) => classes.has(name),
      },
      set className(v: string) {
        classes.clear();
        for (const p of String(v).split(/\s+/).filter(Boolean)) classes.add(p);
      },
      get className() {
        return [...classes].join(' ');
      },
      setAttribute: () => {},
      getAttribute: () => null,
      removeAttribute: () => {},
      getBoundingClientRect: () => ({ left: 0, bottom: 0, top: 0, right: 0 }),
      appendChild: (c: unknown) => {
        (el.childNodes as unknown[]).push(c);
        return c;
      },
      append: (...cs: unknown[]) => {
        (el.childNodes as unknown[]).push(...cs);
      },
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      dispatch: async (ev: string, payload: unknown = {}) => {
        for (const fn of listeners.get(ev) ?? []) {
          await fn(payload);
        }
      },
    };
    let _text = '';
    Object.defineProperty(el, 'textContent', {
      get: () => _text,
      set: (v: string) => {
        _text = String(v);
        (el.childNodes as unknown[]).length = 0;
      },
    });
    return el;
  };

  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const gEls = new Map<string, ReturnType<typeof makeMockEl>>();
  for (const m of glassHtml.matchAll(/\bid="([^"]+)"/g)) {
    gEls.set(m[1]!, makeMockEl('div', m[1]!));
  }
  const thumbToggleRequests: boolean[] = [];
  let onGlassState: ((s: unknown) => void) | null = null;
  vm.runInNewContext(glassJs, {
    setTimeout,
    clearTimeout,
    document: {
      body: makeMockEl('body'),
      activeElement: null,
      getElementById: (id: string) => gEls.get(id) ?? null,
      createElement: (tag: string) => makeMockEl(tag),
      createElementNS: (_ns: string, tag: string) => makeMockEl(tag),
      addEventListener: () => {},
    },
    window: {
      __batonpassGlass: {
        vmAction: () => {},
        openVmMoreMenu: () => {},
        selectSurface: () => {},
        onState: (cb: (s: unknown) => void) => {
          onGlassState = cb;
        },
        vmTreeSetThumbnails: async (enabled: boolean) => {
          thumbToggleRequests.push(enabled);
          return { ok: true, treeThumbnailsEnabled: enabled };
        },
      },
      addEventListener: () => {},
    },
  });

  // Missing/undefined treeThumbnailsEnabled MUST render as OFF ("已关") and clicking enables it (true)
  onGlassState!({
    activeSurface: 'macos',
    state: 'Agent',
    epoch: 1,
    tabs: [],
    vm: {
      state: 'running',
      installed: true,
      hasSavedState: false,
      docked: true,
      humanTakeover: false,
      guestConnected: true,
      guestPermissions: { accessibility: true, screenRecording: true },
      activeFolderCount: 0,
      folderChangedCount: 0,
      processTreeOpen: true,
      processTree: {
        version: 1,
        positions: { liveBranchId: 'br_main', liveHeadNodeId: null, viewNodeId: null, candidateBranchId: null, candidateStatus: 'none', workspaceGeneration: 1, controlOwner: 'Agent' },
        branches: [{ branchId: 'br_main', label: '主分支 (A)', status: 'active', headNodeId: null, parentBranchId: null, forkFromNodeId: null, createdAt: 1, updatedAt: 1 }],
        nodes: [],
      },
    },
  });
  const toggleBtn = gEls.get('btn-tree-toggle-thumbs')!;
  assert.equal(toggleBtn.textContent, '🖼 节点桌面缩略图：已关', 'Missing treeThumbnailsEnabled must default to OFF');
  await (toggleBtn.dispatch as (ev: string) => Promise<void>)('click');
  assert.deepEqual(thumbToggleRequests, [true], 'Clicking default-OFF toggle must request enabling thumbnails');

  // M0-2: handoffRecordWriteFailed surfaces explicit "这次修改未写入交接记录" in guidebar
  onGlassState!({
    activeSurface: 'macos',
    state: 'Agent',
    epoch: 2,
    tabs: [],
    vm: {
      state: 'running',
      installed: true,
      hasSavedState: false,
      docked: true,
      humanTakeover: false,
      processTreeOpen: false,
      handoffRecordWriteFailed: true,
      handoffRecordError: '⚠️ 这次修改未写入交接记录（1 项持久化失败：EACCES）',
      activeFolderCount: 1,
      folderChangedCount: 0,
    },
  });
  assert.match(
    String(gEls.get('guide-text')!.textContent),
    /这次修改未写入交接记录/,
    'M0-2: Glass guide bar must prominently display failed handoff persistence warning',
  );

  // 3. M0-2: recordObservedHandoffEdits records system_observed/observed & NEVER swallows write failures
  const recordedPayloads: Array<Record<string, unknown>> = [];
  const okPersist = recordObservedHandoffEdits({
    edits: ['第一站时间：09:00 → 09:30'],
    branchId: 'br_main',
    anchorNodeId: 'node_1',
    workspaceRevision: 3,
    deltaVersion: 2,
    recordDecision: (input) => {
      recordedPayloads.push(input as unknown as Record<string, unknown>);
    },
  });
  assert.equal(okPersist.recordedCount, 1);
  assert.equal(okPersist.failedCount, 0);
  assert.equal(okPersist.warningMessage, null);
  assert.equal(recordedPayloads[0]!.provenance, 'system_observed');
  assert.equal(recordedPayloads[0]!.status, 'observed', 'M0-2: human_edit on handoff MUST use status="observed", NEVER "confirmed"');

  const failedPersist = recordObservedHandoffEdits({
    edits: ['第一站时间：09:00 → 09:30'],
    branchId: 'br_main',
    anchorNodeId: 'node_1',
    deltaVersion: 3,
    recordDecision: () => {
      throw new Error('EACCES: read-only decisions.json');
    },
  });
  assert.equal(failedPersist.recordedCount, 0);
  assert.equal(failedPersist.failedCount, 1);
  assert.ok(failedPersist.warningMessage && failedPersist.warningMessage.includes('这次修改未写入交接记录'));

  // 4. M0-5: Reserved system mount names NEVER crowd out system Inbox + canonical realpath Inbox detection
  assert.deepEqual([...RESERVED_VM_SYSTEM_MOUNT_NAMES], ['BatonPass Inbox', 'BatonPass Tools']);
  assert.equal(isReservedVmSystemMountName('BatonPass Inbox'), true);
  assert.equal(isReservedVmSystemMountName('batonpass inbox'), true);
  assert.equal(isReservedVmSystemMountName('BatonPass Tools'), true);
  assert.equal(isReservedVmSystemMountName('ProjectA'), false);

  // Exact Codex §8.2 reproduction with M0-5 updated expectation!
  const m05InboxOnly = buildInitialVmFolders(
    [{ mountName: 'BatonPass Inbox', hostPath: 'user', readOnly: true }],
    'system',
  );
  assert.deepEqual(
    m05InboxOnly.map((s) => s.hostPath),
    ['system'],
    'M0-5: User folder named "BatonPass Inbox" MUST NOT crowd out system Inbox',
  );
  assert.equal(m05InboxOnly[0]!.readOnly, false);

  const m05Mixed = buildInitialVmFolders(
    [
      { mountName: 'BatonPass Tools', hostPath: '/tmp/user-tools', readOnly: true },
      { mountName: 'batonpass inbox', hostPath: '/tmp/user-inbox', readOnly: true },
      { mountName: 'WorkRepo', hostPath: '/tmp/work-repo', readOnly: false },
    ],
    '/tmp/system-inbox',
  );
  assert.deepEqual(m05Mixed, [
    { mountName: 'WorkRepo', hostPath: '/tmp/work-repo', readOnly: false },
    { mountName: 'BatonPass Inbox', hostPath: '/tmp/system-inbox', readOnly: false },
  ]);

  // Canonical realpath comparison distinguishes symlinked real Inbox from a colliding user folder name
  const tmpM05 = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-m05-realpath-'));
  try {
    const realInbox = path.join(tmpM05, 'sys-inbox');
    const symlinkInbox = path.join(tmpM05, 'alias-inbox');
    const fakeUserInbox = path.join(tmpM05, 'BatonPass Inbox');
    fs.mkdirSync(realInbox, { recursive: true });
    fs.mkdirSync(fakeUserInbox, { recursive: true });
    fs.symlinkSync(realInbox, symlinkInbox);

    assert.equal(isSystemInboxGrantPath(realInbox, realInbox), true);
    assert.equal(isSystemInboxGrantPath(symlinkInbox, realInbox), true);
    assert.equal(
      isSystemInboxGrantPath(fakeUserInbox, realInbox),
      false,
      'M0-5: Distinct user folder merely named "BatonPass Inbox" MUST NOT match system Inbox path',
    );
  } finally {
    fs.rmSync(tmpM05, { recursive: true, force: true });
  }

  // 5. Source & SECURITY.md invariants
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const securityMd = fs.readFileSync(path.join(appRoot, '..', '..', 'SECURITY.md'), 'utf8');
  assert.match(vmMgrSrc, /private treeThumbnailsEnabled = false;/);
  assert.match(vmMgrSrc, /private thumbnailToggleGeneration = 0;/);
  assert.match(vmMgrSrc, /getFloorEpoch:/);
  assert.match(vmMgrSrc, /getThumbnailGeneration:/);
  assert.match(vmMgrSrc, /isSystemInboxGrantPath\(/);
  assert.match(vmMgrSrc, /recordObservedHandoffEdits\(/);
  assert.match(glassHtml, /id="btn-tree-toggle-thumbs"[^>]*>🖼 节点桌面缩略图：已关</);
  assert.match(securityMd, /默认全部关闭|默认关闭/);
  assert.match(securityMd, /新装与升级后均默认关/);
  assert.match(securityMd, /floorEpoch/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|window\.blur/i.test(glassJs));
});

test('Wave 2 (#354): CollabLandingService headless wiring, CollabDeskHost sender/CSP/preload invariants, ⋯ menu entry without topbar bloat, and zero MCP exposure', async () => {
  // 1. Strict IPC sender gate for CollabDeskHost
  assert.equal(
    isCollabDeskSenderAllowed({
      senderId: 42,
      windowWebContentsId: 42,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/collab-desk.html',
    }),
    true,
  );
  assert.equal(
    isCollabDeskSenderAllowed({
      senderId: 41,
      windowWebContentsId: 42,
      isMainFrame: true,
      frameUrl: 'batonpass://ui/collab-desk.html',
    }),
    false,
  );
  assert.equal(
    isCollabDeskSenderAllowed({
      senderId: 42,
      windowWebContentsId: 42,
      isMainFrame: false,
      frameUrl: 'batonpass://ui/collab-desk.html',
    }),
    false,
  );
  assert.equal(
    isCollabDeskSenderAllowed({
      senderId: 42,
      windowWebContentsId: 42,
      isMainFrame: true,
      frameUrl: 'https://evil.example/collab-desk.html',
    }),
    false,
  );

  // 2. ⋯ menu includes open_collab_desk while Glass topbar stays strictly 5 buttons
  const menuItems = buildVmMoreMenuItems({
    state: 'running',
    docked: true,
    guestConnected: true,
    guestPermsReady: true,
    spatialTool: 'none',
    spatialFenceCount: 0,
    spatialDirectiveCount: 0,
    membraneDropCount: 0,
    activeFolderCount: 1,
    folderChangedCount: 0,
  });
  assert.ok(
    menuItems.some((item) => item.type === 'normal' && item.action === 'open_collab_desk' && item.enabled),
    '⋯ menu MUST expose open_collab_desk entry',
  );
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const tbMatch = glassHtml.match(/<div class="macos-tb-actions">([\s\S]*?)<\/div>/);
  assert.ok(tbMatch, 'macos-tb-actions container must exist');
  const topbarButtons = [...tbMatch[1]!.matchAll(/<button\b/g)];
  assert.equal(topbarButtons.length, 5, 'Glass macOS topbar MUST stay strictly 5 buttons (0 added buttons)');

  // 3. Headless CollabLandingService smoke: startup reconcile, unauthorized path rejection,
  //    trial materialize, M1 copy/preview, M2 candidate, M3 loopback services start/stop, background event tracking
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-collab-service-smoke-'));
  const outsideFile = path.join(tmpRoot, 'outside.xlsx');
  fs.writeFileSync(outsideFile, 'outside', 'utf8');
  const service = new CollabLandingService({
    stateDir: path.join(tmpRoot, 'state'),
    openPathFn: async () => '',
    pickFileFn: async () => outsideFile,
  });
  try {
    const rec = await service.waitForStartupReconcile();
    assert.equal(rec.requiresHumanReview, false);
    assert.deepEqual(rec.lockedTargets, []);

    const stRes = await service.handleInvoke({ action: 'get_state' });
    assert.equal(stRes.ok, true);
    const st = stRes.state as ReturnType<CollabLandingService['getState']>;
    assert.equal(st.parallelBoundaryNotice, PARALLEL_BOUNDARY_NOTICE);
    assert.equal(st.exitManifest.controlledExits.length, 2);
    assert.equal(st.exitManifest.outOfScopeExits.length, 3);

    // Rejects unauthorized path outside shared folders / trial workspace
    const badCopy = await service.handleInvoke({
      action: 'm1_create_host_copy',
      sourceFilePath: outsideFile,
    });
    assert.equal(badCopy.ok, false);

    // Materialize set-a trial workspace with real .xlsx files
    const matRes = await service.handleInvoke({
      action: 'trial_materialize_set',
      setId: 'set-a',
    });
    assert.equal(matRes.ok, true);
    const ws = matRes.trialWorkspace as { activeSetId: string; workspaceDir: string; files: string[] };
    assert.equal(ws.activeSetId, 'set-a');
    assert.ok(ws.files.some((f) => f.endsWith('.xlsx')));

    const itineraryXlsx = path.join(ws.workspaceDir, 'shared', 'itinerary.v1.xlsx');
    assert.ok(fs.existsSync(itineraryXlsx), 'Materialized trial workspace must contain real shared/itinerary.v1.xlsx');

    // Create M1 host copy + preview
    const copyRes = await service.handleInvoke({
      action: 'm1_create_host_copy',
      sourceFilePath: itineraryXlsx,
      targetLabel: '第一站',
      scopeSummary: '仅这次拜访',
    });
    assert.equal(copyRes.ok, true);
    const sess = copyRes.session as { sessionId: string; privateCopyPath: string };
    assert.ok(!/library\/caches/i.test(sess.privateCopyPath));
    const prevRes = await service.handleInvoke({
      action: 'm1_preview_handback',
      sessionId: sess.sessionId,
    });
    assert.equal(prevRes.ok, true);

    // Create M2 single-file candidate inside same authorized dir
    const candRes = await service.handleInvoke({
      action: 'm2_create_candidate',
      sourceFilePath: itineraryXlsx,
      candidateLabel: '乙（访客入口）',
      declaredPremise: '按楼后访客入口排路',
    });
    assert.equal(candRes.ok, true);

    // Start & cleanly stop 127.0.0.1 test services
    const startSrv = await service.handleInvoke({ action: 'm3_start_test_services' });
    assert.equal(startSrv.ok, true);
    const srvState = startSrv.testServices as { running: boolean; smtpHost?: string; smtpPort?: number; erpBaseUrl?: string };
    assert.equal(srvState.running, true);
    assert.equal(srvState.smtpHost, '127.0.0.1');
    assert.ok((srvState.smtpPort ?? 0) > 0);
    assert.match(String(srvState.erpBaseUrl), /^http:\/\/127\.0\.0\.1:/);

    const stopSrv = await service.handleInvoke({ action: 'm3_stop_test_services' });
    assert.equal(stopSrv.ok, true);
    assert.equal((stopSrv.testServices as { running: boolean }).running, false);

    // Background verifiable shared folder change surfaces in getState()
    service.recordBackgroundSharedFolderChange({
      mountName: 'trial-shared',
      relativePath: 'stop2-notes.md',
      eventType: 'modified',
    });
    assert.equal(service.getState().backgroundLatestChange?.relativePath, 'stop2-notes.md');
  } finally {
    await service.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 4. Protocol-scheme, preload, CollabDeskHost & SeatManager security invariants
  const protoSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'protocol-scheme.ts'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'collab-desk-host.ts'), 'utf8');
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  const compiledPreload = path.join(appRoot, 'dist', 'main', 'preload', 'collab-desk-preload.cjs');

  for (const asset of ['/collab-desk.html', '/collab-desk.css', '/collab-desk.js']) {
    assert.ok(protoSrc.includes(`'${asset}'`), `protocol-scheme.ts missing ${asset}`);
  }
  assert.ok(fs.existsSync(compiledPreload), 'collab-desk-preload.cjs must compile to CommonJS');
  const preloadContent = fs.readFileSync(compiledPreload, 'utf8');
  assert.match(preloadContent, /__batonpassCollabDesk/);
  assert.match(preloadContent, /batonpass:collab:invoke/);
  assert.match(preloadContent, /batonpass:collab:state/);
  assert.match(hostSrc, /sandbox:\s*true/);
  assert.match(hostSrc, /contextIsolation:\s*true/);
  assert.match(hostSrc, /nodeIntegration:\s*false/);
  assert.match(hostSrc, /isCollabDeskSenderAllowed/);
  assert.match(vmMgrSrc, /collabLandingService\.dispose/);
  assert.match(vmMgrSrc, /collabDeskHost\.destroy/);
  assert.ok(
    !/CollabLandingService|CollabDeskHost|batonpass:collab:/.test(seatMgrSrc),
    'SeatManager / MCP backend MUST have ZERO CollabLandingService / CollabDeskHost IPC exposure',
  );
});

test('Stage 7 (#367): listWorkspaceFilesInGrants, 26-method NDJSON whitelist, RW trial default + ProcessTree node sync, and VmManager/glass-preload invariants', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batonpass-stage7-studio-'));
  const rwDir = path.join(tmpRoot, 'shared-rw');
  const roDir = path.join(tmpRoot, 'shared-ro');
  const disabledDir = path.join(tmpRoot, 'shared-disabled');
  fs.mkdirSync(path.join(rwDir, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(rwDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(rwDir, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(rwDir, 'deep', 'l2', 'l3'), { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });
  fs.mkdirSync(disabledDir, { recursive: true });

  fs.writeFileSync(path.join(rwDir, 'notes.md'), '# Notes\n', 'utf8');
  fs.writeFileSync(path.join(rwDir, 'sub', 'budget.xlsx'), 'stub', 'utf8');
  fs.writeFileSync(path.join(rwDir, '~$lock.xlsx'), 'temp', 'utf8');
  fs.writeFileSync(path.join(rwDir, '.DS_Store'), 'junk', 'utf8');
  fs.writeFileSync(path.join(rwDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(rwDir, 'node_modules', 'pkg', 'index.js'), '', 'utf8');
  fs.writeFileSync(path.join(rwDir, 'deep', 'l2', 'l3', 'too-deep.txt'), 'deep', 'utf8');
  fs.writeFileSync(path.join(roDir, 'ref.json'), '{"ok":true}\n', 'utf8');
  fs.writeFileSync(path.join(disabledDir, 'hidden.xlsx'), 'x', 'utf8');
  fs.symlinkSync(path.join(roDir, 'ref.json'), path.join(rwDir, 'sym-link.json'));

  try {
    // 1. listWorkspaceFilesInGrants: .xlsx first, skips noise/symlinks/disabled/depth>2, ZERO hostPath
    const files = listWorkspaceFilesInGrants([
      { id: 'g-rw', hostPath: rwDir, mountName: 'Work', mode: 'rw', enabled: true },
      { id: 'g-ro', hostPath: roDir, mountName: 'Ref', mode: 'ro', enabled: true },
      { id: 'g-off', hostPath: disabledDir, mountName: 'Off', mode: 'rw', enabled: false },
    ]);
    assert.equal(files.length, 3);
    assert.equal(files[0]?.relativePath, 'sub/budget.xlsx');
    assert.equal(files[0]?.isWorkbook, true);
    assert.equal(files[0]?.readOnly, false);
    assert.ok(files.some((f) => f.relativePath === 'notes.md' && f.grantId === 'g-rw'));
    assert.ok(files.some((f) => f.relativePath === 'ref.json' && f.readOnly === true));
    const serialized = JSON.stringify(files);
    assert.ok(!serialized.includes('hostPath'));
    assert.ok(!serialized.includes(tmpRoot));

    // 2. parseVmHostNdjsonLine accepts all 6 new Stage 7 bp.tree.* methods & rejects unauthorized methods
    for (const method of [
      'bp.tree.fork_explore',
      'bp.tree.list_slots',
      'bp.tree.compare',
      'bp.tree.propose_merge',
      'bp.tree.merge_status',
      'bp.tree.release_slot',
    ]) {
      const parsed = parseVmHostNdjsonLine(
        JSON.stringify({
          event: 'guest_call',
          connId: 9,
          guestReqId: `req-${method}`,
          method,
          params: {},
        }),
      );
      assert.ok(parsed && parsed.event === 'guest_call' && parsed.method === method);
    }
    assert.equal(
      parseVmHostNdjsonLine(
        JSON.stringify({
          event: 'guest_call',
          connId: 9,
          guestReqId: 'req-bad',
          method: 'bp.tree.commit_merge',
          params: {},
        }),
      ),
      null,
      'Unwhitelisted guest_call methods MUST be rejected at NDJSON parser',
    );

    // 3. CollabLandingService: trial_materialize_set defaults into enabled RW shared folder & syncs Process Tree
    const stateDir = path.join(tmpRoot, 'collab-state');
    const rwGrant = {
      id: 'grant-rw-stage7',
      hostPath: rwDir,
      mountName: 'TrialWorkRW',
      mode: 'rw' as const,
      enabled: true,
    };
    const folderStore = {
      list: () => [rwGrant],
      get: (id: string) => (id === rwGrant.id ? rwGrant : undefined),
    };
    const processTree = new ProcessTreeStore({
      storePath: path.join(tmpRoot, 'pt.json'),
      draftsDir: path.join(tmpRoot, 'drafts'),
    });
    processTree.recordHostActionNode({
      nodeRole: 'normal',
      label: '初始基线',
    });

    let treeChangedCount = 0;
    const service = new CollabLandingService({
      stateDir,
      folderStore,
      processTree,
      onProcessTreeChanged: () => {
        treeChangedCount += 1;
      },
    });
    try {
      const matRes = await service.handleInvoke({ action: 'trial_materialize_set', setId: 'set-a' });
      assert.equal(matRes.ok, true);
      const trialWs = matRes.trialWorkspace as {
        workspaceDir: string;
        sharedMountName?: string;
        relativeSubdir?: string;
      };
      assert.equal(trialWs.sharedMountName, rwGrant.mountName);
      assert.equal(trialWs.relativeSubdir, 'trial-set-a');
      assert.equal(
        fs.realpathSync(trialWs.workspaceDir),
        fs.realpathSync(path.join(rwDir, 'trial-set-a')),
      );

      // M1 create + sanitizeHostCopySessionForUi (zero host paths) + M2 candidate creates Process Tree branch
      const workbookPath = path.join(trialWs.workspaceDir, 'shared', 'itinerary.v1.xlsx');
      const copyRes = await service.handleInvoke({
        action: 'm1_create_host_copy',
        sourceFilePath: workbookPath,
        targetLabel: '第一站',
        scopeSummary: '仅当前过程树节点',
      });
      assert.equal(copyRes.ok, true);
      const activePublic = service.getActiveHostCopySessionPublic();
      assert.ok(activePublic);
      assert.equal(activePublic.fileName, 'itinerary.v1.xlsx');
      const pubJson = JSON.stringify(activePublic);
      assert.ok(!pubJson.includes('privateCopyPath'));
      assert.ok(!pubJson.includes('sourceFilePath'));
      assert.ok(!pubJson.includes(tmpRoot));
      assert.equal(
        sanitizeHostCopySessionForUi(copyRes.session as never).sessionId,
        activePublic.sessionId,
      );

      const candRes = await service.handleInvoke({
        action: 'm2_create_candidate',
        sourceFilePath: workbookPath,
        candidateLabel: '方案乙（访客入口）',
        declaredPremise: '从楼后访客入口进出',
      });
      assert.equal(candRes.ok, true);
      assert.ok(treeChangedCount >= 1, 'M2 candidate creation must trigger Process Tree sync');
      const treeState = processTree.toSanitizedState({ steps: [] });
      assert.ok(
        treeState.branches.some(
          (b) => b.exploreMode === 'single_file_candidate' && b.premise === '从楼后访客入口进出',
        ),
        'M2 candidate must appear as a real single_file_candidate branch on ProcessTreeStore',
      );
    } finally {
      await service.dispose();
    }

    // 4. Static invariants on glass-preload.cts, vm-manager.ts, and seat-manager.ts
    const glassPreloadSrc = fs.readFileSync(
      path.join(appRoot, 'src', 'main', 'preload', 'glass-preload.cts'),
      'utf8',
    );
    for (const fn of [
      'vmTreeInvoke',
      'vmTreeListWorkspaceFiles',
      'vmTreeHostEditStart',
      'vmTreeHostEditOpen',
      'vmTreeHostEditPreview',
      'vmTreeHostEditCommit',
      'vmTreeHostEditDiscard',
      'vmTreeHostEditDemoCopy',
      'vmTreeCreateFileCandidate',
      'vmTreeSetExplorationPolicy',
      'vmTreeCreateExploreSlot',
      'vmTreeReleaseExploreSlot',
      'vmTreeListSlots',
      'vmTreePlanMultiMerge',
      'vmTreeCommitMultiMerge',
      'vmTreeOpenAgentMergeSlot',
      'vmTreeVerifyAgentMergeSlot',
      'vmTreeOpenDeliveryDrawer',
      'vmTreeUpdateNode',
      'vmTreeUpdateBranch',
      'vmTreeDeleteNode',
      'vmTreePruneBranch',
      'vmTreeCleanupBaselines',
    ]) {
      assert.ok(glassPreloadSrc.includes(`${fn}(`), `glass-preload.cts missing ${fn}`);
    }

    const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
    assert.match(vmMgrSrc, /new DesiredMountTable/);
    assert.match(vmMgrSrc, /new ExplorationSlotManager/);
    assert.match(vmMgrSrc, /new MultiNodeMergeOrchestrator/);
    assert.match(vmMgrSrc, /sanitizeMultiNodeMergePlanForPublic/);
    assert.match(vmMgrSrc, /explorationSlots\.revokeSlotsForGrant/);
    assert.match(vmMgrSrc, /mountTable\.applyRemoteAck/);
    assert.match(vmMgrSrc, /explorationHandlers:/);
    assert.match(vmMgrSrc, /case 'open_delivery_drawer':/);
    assert.match(vmMgrSrc, /case 'tree_create_explore_slot':/);
    assert.match(vmMgrSrc, /case 'tree_plan_multi_merge':/);
    assert.match(vmMgrSrc, /case 'tree_commit_multi_merge':/);
    assert.match(vmMgrSrc, /case 'tree_open_agent_merge_slot':/);
    assert.match(vmMgrSrc, /case 'tree_verify_agent_merge_slot':/);
    assert.match(vmMgrSrc, /case 'update_node_metadata':/);
    assert.match(vmMgrSrc, /case 'update_branch_metadata':/);
    assert.match(vmMgrSrc, /case 'delete_node':/);
    assert.match(vmMgrSrc, /case 'prune_branch':/);
    assert.match(vmMgrSrc, /case 'cleanup_boot_baselines':/);
    assert.match(vmMgrSrc, /collectActiveProtectedTreeIds/);

    const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
    assert.ok(
      !/ExplorationSlotManager|MultiNodeMergeOrchestrator|DesiredMountTable/.test(seatMgrSrc),
      'SeatManager / external MCP backend MUST NOT expose Stage 7 slot/merge engines',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
