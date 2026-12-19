import fs from 'node:fs';
import path from 'node:path';
import type {
  VmLifecycleState,
  VmProgressInfo,
  VmWindowMode,
} from '@batonpass/protocol';

export interface VmBinaryPaths {
  workspaceRoot: string;
  vmHostBin: string;
  cloneBin: string;
  vmHostExists: boolean;
  cloneExists: boolean;
}

export type VmHostNdjsonEvent =
  | {
      event: 'progress';
      phase: 'downloading' | 'installing';
      fraction: number;
      bytesDone?: number;
      bytesTotal?: number;
      message: string;
    }
  | {
      event: 'installed';
      vmDir: string;
      macosVersion?: string;
      diskProvisionedBytes?: number;
      diskUsedBytes?: number;
    }
  | {
      event: 'vm_ready';
      pid?: number;
      state: VmLifecycleState;
      windowMode?: VmWindowMode;
      socketPath?: string;
      restoredFromSavedState?: boolean;
    }
  | {
      event: 'state';
      state: VmLifecycleState;
      windowMode?: VmWindowMode;
      message?: string;
    }
  | {
      event: 'error';
      message: string;
    };

export interface VmActionAvailability {
  canInstall: boolean;
  canCancelInstall: boolean;
  canStart: boolean;
  canPause: boolean;
  canResume: boolean;
  canSuspend: boolean;
  canStop: boolean;
  canSwitchWindowMode: boolean;
}

const VALID_VM_STATES = new Set<VmLifecycleState>([
  'not_installed',
  'downloading',
  'installing',
  'stopped',
  'starting',
  'running',
  'paused',
  'suspending',
  'suspended',
  'error',
]);

const VALID_WINDOW_MODES = new Set<VmWindowMode>(['full', 'mini', 'hidden']);

/**
 * Resolves `packages/macos-vm/bin/{batonpass-vmhost,batonpass-clone}` cleanly across both
 * workspace dev runs and hot-linked `/Applications/BatonPass.app` (`BATONPASS_WORKSPACE_ROOT`).
 */
export function resolveVmBinaryPaths(opts?: {
  workspaceRoot?: string;
  moduleDir?: string;
}): VmBinaryPaths {
  const candidates: string[] = [];
  if (opts?.workspaceRoot) candidates.push(path.resolve(opts.workspaceRoot));
  if (process.env.BATONPASS_WORKSPACE_ROOT?.trim()) {
    candidates.push(path.resolve(process.env.BATONPASS_WORKSPACE_ROOT.trim()));
  }
  if (opts?.moduleDir) {
    // apps/batonpass/dist/main -> repo root is ../../../../
    candidates.push(path.resolve(opts.moduleDir, '..', '..', '..', '..'));
    // apps/batonpass/src/main -> repo root is ../../../../
    candidates.push(path.resolve(opts.moduleDir, '..', '..', '..'));
  }
  candidates.push(process.cwd());

  let chosenRoot = candidates[0] ?? process.cwd();
  for (const root of candidates) {
    if (fs.existsSync(path.join(root, 'packages', 'macos-vm'))) {
      chosenRoot = root;
      break;
    }
  }

  const binDir = path.join(chosenRoot, 'packages', 'macos-vm', 'bin');
  const vmHostBin = path.join(binDir, 'batonpass-vmhost');
  const cloneBin = path.join(binDir, 'batonpass-clone');
  return {
    workspaceRoot: chosenRoot,
    vmHostBin,
    cloneBin,
    vmHostExists: fs.existsSync(vmHostBin),
    cloneExists: fs.existsSync(cloneBin),
  };
}

/**
 * Parses a single stdout NDJSON event line emitted by `batonpass-vmhost`.
 * Returns `null` for non-JSON / unrecognized lines (never throws).
 */
export function parseVmHostNdjsonLine(rawLine: string): VmHostNdjsonEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const ev = obj.event;

  if (ev === 'progress') {
    const phase = obj.phase === 'installing' ? 'installing' : obj.phase === 'downloading' ? 'downloading' : null;
    if (!phase) return null;
    const rawFrac = typeof obj.fraction === 'number' && Number.isFinite(obj.fraction) ? obj.fraction : 0;
    const fraction = Math.max(0, Math.min(1, rawFrac));
    return {
      event: 'progress',
      phase,
      fraction,
      ...(typeof obj.bytesDone === 'number' && Number.isFinite(obj.bytesDone) ? { bytesDone: obj.bytesDone } : {}),
      ...(typeof obj.bytesTotal === 'number' && Number.isFinite(obj.bytesTotal) ? { bytesTotal: obj.bytesTotal } : {}),
      message: typeof obj.message === 'string' ? obj.message : '',
    };
  }

  if (ev === 'installed') {
    if (typeof obj.vmDir !== 'string' || !obj.vmDir) return null;
    return {
      event: 'installed',
      vmDir: obj.vmDir,
      ...(typeof obj.macosVersion === 'string' ? { macosVersion: obj.macosVersion } : {}),
      ...(typeof obj.diskProvisionedBytes === 'number' ? { diskProvisionedBytes: obj.diskProvisionedBytes } : {}),
      ...(typeof obj.diskUsedBytes === 'number' ? { diskUsedBytes: obj.diskUsedBytes } : {}),
    };
  }

  if (ev === 'vm_ready') {
    const state =
      typeof obj.state === 'string' && VALID_VM_STATES.has(obj.state as VmLifecycleState)
        ? (obj.state as VmLifecycleState)
        : 'running';
    const windowMode =
      typeof obj.windowMode === 'string' && VALID_WINDOW_MODES.has(obj.windowMode as VmWindowMode)
        ? (obj.windowMode as VmWindowMode)
        : undefined;
    return {
      event: 'vm_ready',
      ...(typeof obj.pid === 'number' ? { pid: obj.pid } : {}),
      state,
      ...(windowMode ? { windowMode } : {}),
      ...(typeof obj.socketPath === 'string' ? { socketPath: obj.socketPath } : {}),
      ...(typeof obj.restoredFromSavedState === 'boolean'
        ? { restoredFromSavedState: obj.restoredFromSavedState }
        : {}),
    };
  }

  if (ev === 'state') {
    if (typeof obj.state !== 'string' || !VALID_VM_STATES.has(obj.state as VmLifecycleState)) {
      return null;
    }
    const windowMode =
      typeof obj.windowMode === 'string' && VALID_WINDOW_MODES.has(obj.windowMode as VmWindowMode)
        ? (obj.windowMode as VmWindowMode)
        : undefined;
    return {
      event: 'state',
      state: obj.state as VmLifecycleState,
      ...(windowMode ? { windowMode } : {}),
      ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
    };
  }

  if (ev === 'error') {
    return {
      event: 'error',
      message: typeof obj.message === 'string' ? obj.message : 'Unknown batonpass-vmhost error',
    };
  }

  return null;
}

export interface VmRpcErrorObject {
  code?: number;
  message?: string;
}

export interface VmRpcResponseEnvelope {
  jsonrpc?: string;
  id?: number | null;
  ok?: boolean;
  result?: Record<string, unknown>;
  error?: string | VmRpcErrorObject | null;
}

/**
 * Builds a newline-delimited UDS JSON-RPC request frame for `batonpass-vmhost`.
 */
export function buildVmRpcRequestLine(
  id: number,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): string {
  return JSON.stringify({ id, token, method, params }) + '\n';
}

/**
 * Parses and validates a single JSON-RPC 2.0 response line from `batonpass-vmhost` ControlServer.
 * Handles both string errors and standard `{ code, message }` error objects (#114 #1),
 * enforces strict response `id` matching (#111 #3), and never throws.
 */
export function parseVmRpcResponseLine(
  rawLine: string,
  expectedId: number,
  method: string,
): { ok: true; result: Record<string, unknown> } | { ok: false; error: string } {
  let parsed: VmRpcResponseEnvelope;
  try {
    const raw = JSON.parse(rawLine.trim()) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `Malformed JSON response from VM host for ${method}` };
    }
    parsed = raw as VmRpcResponseEnvelope;
  } catch {
    return { ok: false, error: `Malformed JSON response from VM host for ${method}` };
  }

  if (parsed.id !== expectedId) {
    return { ok: false, error: `Mismatched VM RPC response id for ${method}` };
  }

  if (parsed.ok === false || parsed.error != null) {
    const errVal = parsed.error;
    let message: string;
    if (typeof errVal === 'string' && errVal.trim()) {
      message = errVal;
    } else if (errVal && typeof errVal === 'object') {
      const objMsg = typeof errVal.message === 'string' && errVal.message.trim() ? errVal.message : null;
      message = objMsg ?? JSON.stringify(errVal);
    } else {
      message = `VM RPC failed: ${method}`;
    }
    return { ok: false, error: message };
  }

  const result =
    parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
      ? parsed.result
      : {};
  return { ok: true, result };
}

export interface VmDiskStats {
  installed: boolean;
  diskUsedBytes: number;
  diskProvisionedBytes: number;
  hasSavedState: boolean;
  macosVersion?: string;
  cpuCount?: number;
  memoryBytes?: number;
}

function safeLstatRegularFile(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

/**
 * Inspects a VM bundle directory using `lstatSync` (refusing symlinks/non-regular files) and `O_NOFOLLOW`
 * for `vm-config.json`. Requires `disk.img`, `AuxiliaryStorage.img`, AND `vm-config.json` (which
 * `Installer.swift` writes atomically ONLY after `VZMacOSInstaller.install()` completes) so interrupted
 * half-installs are never misclassified as installed (#111 #4, #114 #2).
 */
export function inspectVmBundleOnDisk(vmDir: string): VmDiskStats {
  const cfgPath = path.join(vmDir, 'vm-config.json');
  const diskPath = path.join(vmDir, 'disk.img');
  const auxPath = path.join(vmDir, 'AuxiliaryStorage.img');
  const savePath = path.join(vmDir, 'state.vzsave');

  const diskSt = safeLstatRegularFile(diskPath);
  const cfgSt = safeLstatRegularFile(cfgPath);
  const auxSt = safeLstatRegularFile(auxPath);
  const saveSt = safeLstatRegularFile(savePath);
  const installed = Boolean(diskSt && cfgSt && auxSt);

  let diskUsedBytes = 0;
  let diskProvisionedBytes = 0;
  if (diskSt) {
    diskProvisionedBytes = diskSt.size;
    // Sparse APFS files allocate 512-byte blocks on disk (typically far smaller than provisioned size)
    diskUsedBytes = typeof diskSt.blocks === 'number' && diskSt.blocks >= 0 ? diskSt.blocks * 512 : diskSt.size;
  }

  let macosVersion: string | undefined;
  let cpuCount: number | undefined;
  let memoryBytes: number | undefined;
  if (cfgSt && cfgSt.size <= 64 * 1024) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(cfgPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.macosVersion === 'string') macosVersion = parsed.macosVersion;
      if (typeof parsed.cpuCount === 'number' && parsed.cpuCount > 0) cpuCount = parsed.cpuCount;
      if (typeof parsed.memoryBytes === 'number' && parsed.memoryBytes > 0) memoryBytes = parsed.memoryBytes;
    } catch {} finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  return {
    installed,
    diskUsedBytes,
    diskProvisionedBytes,
    hasSavedState: Boolean(saveSt),
    macosVersion,
    cpuCount,
    memoryBytes,
  };
}

/**
 * Pure IPC sender verification matching BatonPass's glass/membrane/commit-card standard:
 * strictly requires matching Studio WebContents ID, exact mainFrame, and `batonpass://ui/vm-studio.html`.
 */
export function isVmStudioSenderAllowed(params: {
  senderId: number;
  expectedSenderId: number | null;
  isMainFrame: boolean;
  frameUrl: string;
  trustedOrigin?: string;
}): boolean {
  const origin = params.trustedOrigin ?? 'batonpass://ui';
  if (params.expectedSenderId === null || params.senderId !== params.expectedSenderId) {
    return false;
  }
  if (!params.isMainFrame) return false;
  return params.frameUrl.startsWith(`${origin}/vm-studio.html`);
}

/**
 * Pure UI action-availability state machine preventing invalid concurrent VM operations.
 */
export function computeVmActionAvailability(ctx: {
  state: VmLifecycleState;
  hasSavedState: boolean;
  vmHostBinaryReady: boolean;
  virtualizationSupported: boolean;
  hasInstalledImage: boolean;
}): VmActionAvailability {
  const st = ctx.state;
  const hostReady = ctx.vmHostBinaryReady && ctx.virtualizationSupported;
  const isBusyInstall = st === 'downloading' || st === 'installing';
  const isRunning = st === 'running';
  const isPaused = st === 'paused';
  const isActiveVm = isRunning || isPaused;

  return {
    canInstall: hostReady && !ctx.hasInstalledImage && (st === 'not_installed' || st === 'error'),
    canCancelInstall: isBusyInstall,
    canStart:
      hostReady &&
      ctx.hasInstalledImage &&
      (st === 'stopped' || st === 'suspended' || st === 'error'),
    canPause: isRunning,
    canResume: isPaused,
    canSuspend: isActiveVm,
    canStop: isActiveVm || st === 'starting',
    canSwitchWindowMode: isActiveVm,
  };
}

export function formatVmLifecycleLabel(state: VmLifecycleState): string {
  switch (state) {
    case 'not_installed':
      return '未部署';
    case 'downloading':
      return '下载镜像中';
    case 'installing':
      return '安装中';
    case 'stopped':
      return '已关机';
    case 'starting':
      return '启动中';
    case 'running':
      return '运行中';
    case 'paused':
      return '已冻结';
    case 'suspending':
      return '挂起中';
    case 'suspended':
      return '已挂起';
    case 'error':
      return '异常';
  }
}

export function toVmProgress(ev: Extract<VmHostNdjsonEvent, { event: 'progress' }>): VmProgressInfo {
  return {
    phase: ev.phase,
    fraction: ev.fraction,
    ...(ev.bytesDone !== undefined ? { bytesDone: ev.bytesDone } : {}),
    ...(ev.bytesTotal !== undefined ? { bytesTotal: ev.bytesTotal } : {}),
    message: ev.message,
  };
}

/**
 * Computes the canonical external-volume VM storage directory matching `@batonpass/core`'s `vm-planner.ts`:
 * `<volumePath>/BatonPass/vms` (single source of truth between planner, UI selector, and `setStorageDir`).
 */
export function externalVolumeVmStorageDir(volumePath: string): string {
  return path.resolve(volumePath, 'BatonPass', 'vms');
}

export function computeAllowedVmStorageDirs(
  volumes: ReadonlyArray<{ path: string; isExternal: boolean }> | null | undefined,
  defaultStorageRoot: string,
): Set<string> {
  const allowed = new Set<string>([path.resolve(defaultStorageRoot)]);
  if (volumes) {
    for (const vol of volumes) {
      if (vol.isExternal && vol.path) {
        allowed.add(externalVolumeVmStorageDir(vol.path));
      }
    }
  }
  return allowed;
}
