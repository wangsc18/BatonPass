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
  computeAllowedVmStorageDirs,
  computeDiskExpandOptions,
  computeVmActionAvailability,
  computeVmConfigEditMode,
  computeVmDockScreenRect,
  computeVmTakeoverUiState,
  countFolderDiffEntries,
  electronDipRectToCocoaRect,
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
  isTimelineSenderAllowed,
  isVmStudioSenderAllowed,
  MAX_DISK_GB,
  MIN_DISK_GB,
  parseVmHostNdjsonLine,
  parseVmRpcResponseLine,
  resolveVmBinaryPaths,
  runDecoupledHumanTakeover,
  toVmProgress,
  updateVmBundleConfigOnDisk,
  validateVmCustomConfig,
} from '../src/main/vm-studio-state.js';
import {
  ApfsFolderTimeMachine,
  computeVmAutoPlan,
  DEFAULT_VM_STORAGE_ROOT,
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

  // 3. Slimmed macOS toolbar contains strictly the 4 core action buttons (zero secondary button clutter)
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const actionsMatch = /<div class="macos-tb-actions">([\s\S]*?)<\/div>/.exec(glassHtml);
  assert.ok(actionsMatch, 'glass.html must contain .macos-tb-actions');
  const buttonIds = [...actionsMatch![1]!.matchAll(/<button[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    buttonIds,
    ['btn-macos-spatial-steer', 'btn-macos-more', 'btn-vm-takeover', 'btn-vm-handoff'],
    'Slimmed macOS toolbar right-side actions must contain ONLY the 4 core buttons',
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
          throw new Error('Injected failure on repo-b');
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
  assert.match(vmMgrSrc, /timelineBefore\.recordingEnabled === true/);
  assert.match(vmMgrSrc, /floorAfter\.epoch === floorBefore\.epoch/);
  assert.match(vmMgrSrc, /floorAfter\.seatInstanceId === floorBefore\.seatInstanceId/);
  assert.match(vmMgrSrc, /timelineAfter\.workspaceRevision === timelineBefore\.workspaceRevision/);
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
