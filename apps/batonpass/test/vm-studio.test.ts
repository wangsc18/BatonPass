import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildVmRpcRequestLine,
  computeAllowedVmStorageDirs,
  computeVmActionAvailability,
  externalVolumeVmStorageDir,
  formatVmLifecycleLabel,
  inspectVmBundleOnDisk,
  isVmStudioSenderAllowed,
  parseVmHostNdjsonLine,
  parseVmRpcResponseLine,
  resolveVmBinaryPaths,
  toVmProgress,
} from '../src/main/vm-studio-state.js';
import { computeVmAutoPlan, DEFAULT_VM_STORAGE_ROOT } from '@batonpass/core';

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
    JSON.stringify({ event: 'state', state: 'paused', windowMode: 'mini', message: 'Paused by user' }),
  );
  assert.ok(st && st.event === 'state');
  assert.equal(st.state, 'paused');
  assert.equal(st.windowMode, 'mini');

  const errEv = parseVmHostNdjsonLine(JSON.stringify({ event: 'error', message: 'Disk full' }));
  assert.ok(errEv && errEv.event === 'error');
  assert.equal(errEv.message, 'Disk full');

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

  // Installed & suspended -> canStart (resume from saved state) enabled
  const suspended = computeVmActionAvailability({
    state: 'suspended',
    hasSavedState: true,
    vmHostBinaryReady: true,
    virtualizationSupported: true,
    hasInstalledImage: true,
  });
  assert.equal(suspended.canStart, true);
  assert.equal(suspended.canPause, false);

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

  // 4. SeatManager (BatonPassBackend exposed to MCP) MUST NEVER expose VM or folder-grant methods!
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  assert.ok(!/FolderGrantStore|ApfsFolderTimeMachine|VmManager|vm\.set_folders|startInstall/.test(seatMgrSrc),
    'SeatManager / MCP backend must have ZERO VM or folder-grant exposure');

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
