import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  GUEST_CALL_METHODS,
  type ActiveVmFolderShare,
  type AgentSessionIdentity,
  type FolderDiffSummary,
  type FolderSnapshotMeta,
  type GuestCallMethod,
  type ProcessTreeBranch,
  type ProcessTreeNode,
  type ProcessTreeThreePositions,
  type SharedFolderGrant,
  type VmAutoPlan,
  type VmHostProfile,
  type VmLifecycleState,
  type VmMicPermissionStatus,
  type VmProgressInfo,
  type VmRestoreImageInfo,
  type VmRewindDirective,
  type VmTimelineCheckpoint,
  type VmWindowMode,
} from '@batonpass/protocol';
import {
  isReservedSystemMountName,
  RESERVED_SYSTEM_MOUNT_NAMES,
  sanitizeAgentSessionIdentity,
  type ApfsFolderTimeMachine,
  type ProcessTreeStore,
  type WorkspaceCoordinator,
} from '@batonpass/core';
import {
  inspectGptRecoveryLayout,
  relocateTrailingRecoveryPartitionInFd,
} from './gpt-relocate.js';

export interface VmBinaryPaths {
  workspaceRoot: string;
  vmHostBin: string;
  cloneBin: string;
  guestToolsDir: string;
  vmHostExists: boolean;
  cloneExists: boolean;
  guestToolsExists: boolean;
}

export interface VmGuestPermissionsState {
  accessibility: boolean;
  screenRecording: boolean;
}

export interface VmGuestDisplaySize {
  width: number;
  height: number;
  scale: number;
}

export type VmSpatialToolKind = 'none' | 'steer' | 'allowFence' | 'denyFence';

export interface VmHostNormalizedRect {
  nx: number;
  ny: number;
  nw: number;
  nh: number;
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
      audioOutputEnabled?: boolean;
      microphoneEnabled?: boolean;
      micPermission?: VmMicPermissionStatus;
    }
  | {
      event: 'state';
      state: VmLifecycleState;
      windowMode?: VmWindowMode;
      message?: string;
      audioOutputEnabled?: boolean;
      microphoneEnabled?: boolean;
      micPermission?: VmMicPermissionStatus;
    }
  | {
      event: 'guest_agent';
      connected: boolean;
      permissions: VmGuestPermissionsState;
      displaySize?: VmGuestDisplaySize;
    }
  | {
      event: 'guest_call';
      connId: number;
      guestReqId: string;
      method: GuestCallMethod;
      params: Record<string, unknown>;
      agent?: AgentSessionIdentity;
    }
  | {
      event: 'guest_cancel';
      connId: number;
      guestReqId: string;
    }
  | {
      event: 'ui_action';
      action: 'open_studio' | 'redock' | 'expand_from_mini' | 'exit_process_tree';
    }
  | {
      event: 'ui_action';
      action: 'human_takeover_input';
      trigger?: 'pointer' | 'wheel';
    }
  | {
      event: 'ui_action';
      action: 'hover_brake';
      active: boolean;
    }
  | {
      event: 'ui_action';
      action: 'spatial_directive';
      rect: VmHostNormalizedRect;
      instruction: string;
    }
  | {
      event: 'ui_action';
      action: 'spatial_fence_add';
      kind: 'allow' | 'deny';
      rect: VmHostNormalizedRect;
      label?: string;
    }
  | {
      event: 'ui_action';
      action: 'spatial_clear_spatial';
    }
  | {
      event: 'ui_action';
      action: 'spatial_tool_changed';
      tool: VmSpatialToolKind;
    }
  | {
      event: 'ui_action';
      action: 'membrane_file_drop';
      paths: string[];
    }
  | {
      event: 'ui_action';
      action: 'membrane_file_dragout';
      fileNames: string[];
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
  canSnapshotVm: boolean;
  canExpandDisk: boolean;
  canRelocateRecovery: boolean;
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
const VALID_SPATIAL_TOOLS = new Set<VmSpatialToolKind>(['none', 'steer', 'allowFence', 'denyFence']);
const VALID_GUEST_CALL_METHODS = new Set<string>(GUEST_CALL_METHODS);
const VALID_MIC_PERMISSIONS = new Set<VmMicPermissionStatus>([
  'authorized',
  'denied',
  'restricted',
  'not_determined',
  'unsupported',
]);

export function parseMicPermissionStatus(raw: unknown): VmMicPermissionStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase().replace(/-/g, '_');
  if (VALID_MIC_PERMISSIONS.has(normalized as VmMicPermissionStatus)) {
    return normalized as VmMicPermissionStatus;
  }
  return undefined;
}

function parseNormalizedRectField(raw: unknown): VmHostNormalizedRect | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.nx !== 'number' ||
    typeof r.ny !== 'number' ||
    typeof r.nw !== 'number' ||
    typeof r.nh !== 'number' ||
    !Number.isFinite(r.nx) ||
    !Number.isFinite(r.ny) ||
    !Number.isFinite(r.nw) ||
    !Number.isFinite(r.nh)
  ) {
    return null;
  }
  if (r.nx < 0 || r.ny < 0 || r.nx > 1 || r.ny > 1 || r.nw <= 0 || r.nh <= 0) {
    return null;
  }
  if (r.nx + r.nw > 1 + 1e-6 || r.ny + r.nh > 1 + 1e-6) {
    return null;
  }
  const ix = Math.max(0, Math.min(10_000, Math.round(r.nx * 10_000)));
  const iy = Math.max(0, Math.min(10_000, Math.round(r.ny * 10_000)));
  let iw = Math.max(1, Math.min(10_000 - ix, Math.round(r.nw * 10_000)));
  let ih = Math.max(1, Math.min(10_000 - iy, Math.round(r.nh * 10_000)));
  while (iw > 0 && ix / 10_000 + iw / 10_000 > 1) iw -= 1;
  while (ih > 0 && iy / 10_000 + ih / 10_000 > 1) ih -= 1;
  if (iw <= 0 || ih <= 0) return null;
  return {
    nx: ix / 10_000,
    ny: iy / 10_000,
    nw: iw / 10_000,
    nh: ih / 10_000,
  };
}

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
  const guestToolsDir = path.join(binDir, 'guest-tools');
  let guestToolsExists = false;
  try {
    const st = fs.lstatSync(guestToolsDir);
    guestToolsExists = !st.isSymbolicLink() && st.isDirectory();
  } catch {
    guestToolsExists = false;
  }
  return {
    workspaceRoot: chosenRoot,
    vmHostBin,
    cloneBin,
    guestToolsDir,
    vmHostExists: fs.existsSync(vmHostBin),
    cloneExists: fs.existsSync(cloneBin),
    guestToolsExists,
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

  if (ev === 'vm_ready' || ev === 'ready') {
    const state =
      typeof obj.state === 'string' && VALID_VM_STATES.has(obj.state as VmLifecycleState)
        ? (obj.state as VmLifecycleState)
        : 'running';
    const windowMode =
      typeof obj.windowMode === 'string' && VALID_WINDOW_MODES.has(obj.windowMode as VmWindowMode)
        ? (obj.windowMode as VmWindowMode)
        : undefined;
    const micPermission = parseMicPermissionStatus(obj.micPermission);
    return {
      event: 'vm_ready',
      ...(typeof obj.pid === 'number' ? { pid: obj.pid } : {}),
      state,
      ...(windowMode ? { windowMode } : {}),
      ...(typeof obj.socketPath === 'string' ? { socketPath: obj.socketPath } : {}),
      ...(typeof obj.restoredFromSavedState === 'boolean'
        ? { restoredFromSavedState: obj.restoredFromSavedState }
        : {}),
      ...(typeof obj.audioOutputEnabled === 'boolean'
        ? { audioOutputEnabled: obj.audioOutputEnabled }
        : {}),
      ...(typeof obj.microphoneEnabled === 'boolean'
        ? { microphoneEnabled: obj.microphoneEnabled }
        : {}),
      ...(micPermission ? { micPermission } : {}),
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
    const micPermission = parseMicPermissionStatus(obj.micPermission);
    return {
      event: 'state',
      state: obj.state as VmLifecycleState,
      ...(windowMode ? { windowMode } : {}),
      ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
      ...(typeof obj.audioOutputEnabled === 'boolean'
        ? { audioOutputEnabled: obj.audioOutputEnabled }
        : {}),
      ...(typeof obj.microphoneEnabled === 'boolean'
        ? { microphoneEnabled: obj.microphoneEnabled }
        : {}),
      ...(micPermission ? { micPermission } : {}),
    };
  }

  if (ev === 'guest_agent') {
    const connected = Boolean(obj.connected);
    const rawPerms =
      obj.permissions && typeof obj.permissions === 'object' && !Array.isArray(obj.permissions)
        ? (obj.permissions as Record<string, unknown>)
        : {};
    const permissions: VmGuestPermissionsState = {
      accessibility: Boolean(rawPerms.accessibility),
      screenRecording: Boolean(rawPerms.screenRecording),
    };
    let displaySize: VmGuestDisplaySize | undefined;
    if (obj.displaySize && typeof obj.displaySize === 'object' && !Array.isArray(obj.displaySize)) {
      const ds = obj.displaySize as Record<string, unknown>;
      if (
        typeof ds.width === 'number' &&
        Number.isFinite(ds.width) &&
        ds.width > 0 &&
        typeof ds.height === 'number' &&
        Number.isFinite(ds.height) &&
        ds.height > 0
      ) {
        displaySize = {
          width: Math.round(ds.width),
          height: Math.round(ds.height),
          scale: typeof ds.scale === 'number' && Number.isFinite(ds.scale) && ds.scale > 0 ? ds.scale : 1,
        };
      }
    }
    return {
      event: 'guest_agent',
      connected,
      permissions,
      ...(displaySize ? { displaySize } : {}),
    };
  }

  if (ev === 'ui_action') {
    if (
      obj.action === 'open_studio' ||
      obj.action === 'redock' ||
      obj.action === 'expand_from_mini' ||
      obj.action === 'exit_process_tree'
    ) {
      return { event: 'ui_action', action: obj.action };
    }
    if (obj.action === 'human_takeover_input') {
      const trigger =
        obj.trigger === 'pointer' || obj.trigger === 'wheel' ? obj.trigger : undefined;
      return {
        event: 'ui_action',
        action: 'human_takeover_input',
        ...(trigger ? { trigger } : {}),
      };
    }
    if (obj.action === 'hover_brake') {
      if (typeof obj.active !== 'boolean') return null;
      return {
        event: 'ui_action',
        action: 'hover_brake',
        active: obj.active,
      };
    }
    if (obj.action === 'spatial_directive') {
      const rect = parseNormalizedRectField(obj.rect);
      if (!rect || typeof obj.instruction !== 'string') return null;
      const instruction = obj.instruction.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
      if (instruction.length === 0 || instruction.length > 200) return null;
      return {
        event: 'ui_action',
        action: 'spatial_directive',
        rect,
        instruction,
      };
    }
    if (obj.action === 'spatial_fence_add') {
      const rect = parseNormalizedRectField(obj.rect);
      if (!rect || (obj.kind !== 'allow' && obj.kind !== 'deny')) return null;
      let label: string | undefined;
      if (obj.label !== undefined) {
        if (typeof obj.label !== 'string') return null;
        const cleanLabel = obj.label.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
        if (cleanLabel.length > 60) return null;
        if (cleanLabel.length > 0) label = cleanLabel;
      }
      return {
        event: 'ui_action',
        action: 'spatial_fence_add',
        kind: obj.kind,
        rect,
        ...(label ? { label } : {}),
      };
    }
    if (obj.action === 'spatial_clear_spatial') {
      return {
        event: 'ui_action',
        action: 'spatial_clear_spatial',
      };
    }
    if (obj.action === 'spatial_tool_changed') {
      if (typeof obj.tool !== 'string' || !VALID_SPATIAL_TOOLS.has(obj.tool as VmSpatialToolKind)) {
        return null;
      }
      return {
        event: 'ui_action',
        action: 'spatial_tool_changed',
        tool: obj.tool as VmSpatialToolKind,
      };
    }
    if (obj.action === 'membrane_file_drop') {
      if (!Array.isArray(obj.paths) || obj.paths.length === 0 || obj.paths.length > 12) {
        return null;
      }
      const validPaths: string[] = [];
      for (const item of obj.paths) {
        if (
          typeof item !== 'string' ||
          item.length === 0 ||
          item.length > 4096 ||
          item.includes('\0') ||
          !item.startsWith('/')
        ) {
          return null;
        }
        validPaths.push(item);
      }
      return {
        event: 'ui_action',
        action: 'membrane_file_drop',
        paths: validPaths,
      };
    }
    if (obj.action === 'membrane_file_dragout') {
      if (!Array.isArray(obj.fileNames) || obj.fileNames.length === 0 || obj.fileNames.length > 8) {
        return null;
      }
      const cleanNames: string[] = [];
      for (const item of obj.fileNames) {
        if (typeof item !== 'string' || item.includes('\0') || item.includes('/') || item.includes('\\')) {
          return null;
        }
        const cleaned = item.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
        if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 160) {
          return null;
        }
        cleanNames.push(cleaned);
      }
      return {
        event: 'ui_action',
        action: 'membrane_file_dragout',
        fileNames: cleanNames,
      };
    }
    return null;
  }

  if (ev === 'guest_call') {
    if (
      typeof obj.connId !== 'number' ||
      !Number.isInteger(obj.connId) ||
      obj.connId <= 0
    ) {
      return null;
    }
    if (
      typeof obj.guestReqId !== 'string' ||
      obj.guestReqId.trim().length === 0 ||
      obj.guestReqId.length > 128 ||
      /[\x00-\x1f\x7f]/.test(obj.guestReqId)
    ) {
      return null;
    }
    if (typeof obj.method !== 'string' || !VALID_GUEST_CALL_METHODS.has(obj.method)) {
      return null;
    }
    const params =
      obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
        ? (obj.params as Record<string, unknown>)
        : {};
    const agent = sanitizeAgentSessionIdentity(
      obj.agent && typeof obj.agent === 'object' && !Array.isArray(obj.agent)
        ? (obj.agent as Partial<AgentSessionIdentity>)
        : undefined,
    );
    return {
      event: 'guest_call',
      connId: obj.connId,
      guestReqId: obj.guestReqId.trim(),
      method: obj.method as GuestCallMethod,
      params,
      ...(agent ? { agent } : {}),
    };
  }

  if (ev === 'guest_cancel') {
    if (
      typeof obj.connId !== 'number' ||
      !Number.isInteger(obj.connId) ||
      obj.connId <= 0
    ) {
      return null;
    }
    if (
      typeof obj.guestReqId !== 'string' ||
      obj.guestReqId.trim().length === 0 ||
      obj.guestReqId.length > 128 ||
      /[\x00-\x1f\x7f]/.test(obj.guestReqId)
    ) {
      return null;
    }
    return {
      event: 'guest_cancel',
      connId: obj.connId,
      guestReqId: obj.guestReqId.trim(),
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
  needsRecoveryRelocation: boolean;
  trailingFreeBytes: number;
  macosVersion?: string;
  cpuCount?: number;
  memoryBytes?: number;
  audioOutputEnabled?: boolean;
  microphoneEnabled?: boolean;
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
  let audioOutputEnabled = true;
  let microphoneEnabled = false;
  if (cfgSt && cfgSt.size <= 64 * 1024) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(cfgPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.macosVersion === 'string') macosVersion = parsed.macosVersion;
      if (typeof parsed.cpuCount === 'number' && parsed.cpuCount > 0) cpuCount = parsed.cpuCount;
      if (typeof parsed.memoryBytes === 'number' && parsed.memoryBytes > 0) memoryBytes = parsed.memoryBytes;
      if (typeof parsed.audioOutputEnabled === 'boolean') audioOutputEnabled = parsed.audioOutputEnabled;
      if (typeof parsed.microphoneEnabled === 'boolean') microphoneEnabled = parsed.microphoneEnabled;
    } catch {} finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  const gptLayout = installed
    ? inspectGptRecoveryLayout(diskPath)
    : { needsRecoveryRelocation: false, trailingFreeBytes: 0 };

  return {
    installed,
    diskUsedBytes,
    diskProvisionedBytes,
    hasSavedState: Boolean(saveSt),
    needsRecoveryRelocation: gptLayout.needsRecoveryRelocation,
    trailingFreeBytes: gptLayout.trailingFreeBytes,
    macosVersion,
    cpuCount,
    memoryBytes,
    audioOutputEnabled,
    microphoneEnabled,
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
 * Pure IPC sender verification for the trusted Operation Timeline & Rewind `modal-panel` window (Wave 4 #271):
 * strictly requires matching Timeline WebContents ID, exact mainFrame, and `batonpass://ui/timeline.html`.
 */
export function isTimelineSenderAllowed(params: {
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
  return params.frameUrl.startsWith(`${origin}/timeline.html`);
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
  currentDiskGb?: number;
  needsRecoveryRelocation?: boolean;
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
    canSnapshotVm: ctx.hasInstalledImage && !ctx.hasSavedState && st === 'stopped',
    canExpandDisk:
      ctx.hasInstalledImage &&
      !ctx.hasSavedState &&
      st === 'stopped' &&
      (typeof ctx.currentDiskGb !== 'number' || ctx.currentDiskGb < MAX_DISK_GB),
    canRelocateRecovery:
      ctx.hasInstalledImage &&
      !ctx.hasSavedState &&
      st === 'stopped' &&
      Boolean(ctx.needsRecoveryRelocation),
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

const GIB = 1024 ** 3;
export const MIN_DISK_GB = 24;
export const MAX_DISK_GB = 512;
export const RECOMMENDED_MIN_DISK_GB = 32;
const DEFAULT_DISK_GB_CANDIDATES = [24, 32, 40, 48, 64, 80, 96, 128] as const;
const DEFAULT_MEMORY_GB_CANDIDATES = [4, 6, 8, 10, 12, 16, 24, 32] as const;
const DEFAULT_CPU_CANDIDATES = [2, 3, 4, 6, 8, 10, 12] as const;

export type VmPresetKey = 'eco' | 'balanced' | 'performance';
export type VmConfigPresetId = VmPresetKey | 'custom';
export type VmConfigEditMode = 'all' | 'cpu_mem_only' | 'locked';

export interface VmPresetOption {
  id: VmPresetKey;
  label: string;
  description: string;
  cpuCount: number;
  memoryGb: number;
  memoryBytes: number;
  diskGb: number;
  diskSizeBytes: number;
}

export interface VmSelectedConfig {
  preset: VmConfigPresetId;
  cpuCount: number;
  memoryGb: number;
  memoryBytes: number;
  diskGb: number;
  diskSizeBytes: number;
}

export interface VmConfigOptionsPayload {
  presets: VmPresetOption[];
  cpuOptions: number[];
  memoryGbOptions: number[];
  diskGbOptions: number[];
  minCpu: number;
  maxCpu: number;
  minMemoryGb: number;
  maxMemoryGb: number;
  minDiskGb: number;
  maxDiskGb: number;
}

function clampInt(val: number, min: number, max: number): number {
  const rounded = Math.round(val);
  if (!Number.isFinite(rounded)) return min;
  return Math.max(min, Math.min(max, rounded));
}

function uniqueSortedNumbers(values: Iterable<number>): number[] {
  return [...new Set([...values].filter((v) => Number.isFinite(v)))].sort((a, b) => a - b);
}

/**
 * Dynamically builds hardware-adaptive VM presets (`eco` / `balanced` / `performance`) and legal
 * CPU / Memory / Sparse Disk dropdown options from live host hardware (`VmHostProfile`), `VmAutoPlan`,
 * and Apple's `VZMacOSRestoreImage` minimums — zero hardcoded machine assumptions (#123 #2).
 */
export function buildVmConfigOptions(
  profile: VmHostProfile | null | undefined,
  plan: VmAutoPlan | null | undefined,
  restoreImage?: VmRestoreImageInfo | null,
): VmConfigOptionsPayload {
  const hostCores = Math.max(2, Math.floor(profile?.cpuCores || 8));
  const hostRamBytes = Math.max(8 * GIB, profile?.memoryBytes || 16 * GIB);
  const hostRamGb = Math.max(8, Math.round(hostRamBytes / GIB));

  const minCpu = Math.max(
    2,
    Math.min(hostCores, Math.ceil(restoreImage?.minimumSupportedCPUCount ?? 2)),
  );
  const maxCpu = Math.max(minCpu, Math.min(12, hostCores));

  const minMemoryGb = Math.max(
    4,
    Math.ceil((restoreImage?.minimumSupportedMemorySize ?? 4 * GIB) / GIB),
  );
  const maxMemoryGb = Math.max(
    minMemoryGb,
    Math.min(32, Math.floor(Math.max(minMemoryGb * GIB, hostRamBytes - 2 * GIB) / GIB)),
  );

  const minDiskGb = MIN_DISK_GB;
  const maxDiskGb = MAX_DISK_GB;

  const balancedCpu = clampInt(plan?.cpuCount ?? Math.min(4, maxCpu), minCpu, maxCpu);
  const balancedMemGb = clampInt(
    Math.round((plan?.memoryBytes ?? Math.min(6, maxMemoryGb) * GIB) / GIB),
    minMemoryGb,
    maxMemoryGb,
  );
  const balancedDiskGb = clampInt(
    Math.round((plan?.diskSizeBytes ?? 64 * GIB) / GIB),
    minDiskGb,
    maxDiskGb,
  );

  const ecoCpu = clampInt(Math.max(minCpu, Math.min(4, Math.floor(hostCores / 2))), minCpu, maxCpu);
  const ecoMemGb = minMemoryGb;
  const ecoDiskGb = clampInt(32, minDiskGb, maxDiskGb);

  const perfCpu = clampInt(
    Math.min(hostCores, Math.max(balancedCpu, Math.min(8, Math.max(minCpu, hostCores - 2)))),
    minCpu,
    maxCpu,
  );
  // High-performance RAM: <= hostRam - 4 GB, >= minMemoryGb, <= 16 GB (yields 4 GB on 8 GB Mac, 8 GB on 16 GB Mac, 12 GB on 24 GB Mac, 16 GB on 32+ GB Mac)
  const perfMemTarget = Math.min(
    16,
    Math.max(balancedMemGb, Math.floor(hostRamGb / 2)),
    Math.max(minMemoryGb, hostRamGb - 4),
  );
  const perfMemGb = clampInt(perfMemTarget, minMemoryGb, maxMemoryGb);
  const perfDiskGb = clampInt(Math.min(128, Math.max(80, balancedDiskGb)), minDiskGb, maxDiskGb);

  const presets: VmPresetOption[] = [
    {
      id: 'eco',
      label: '🪶 极致省内存',
      description: '轻载省内存，给宿主机留出最大余量',
      cpuCount: ecoCpu,
      memoryGb: ecoMemGb,
      memoryBytes: ecoMemGb * GIB,
      diskGb: ecoDiskGb,
      diskSizeBytes: ecoDiskGb * GIB,
    },
    {
      id: 'balanced',
      label: '⚡ 均衡推荐',
      description: '按本机硬件自动推荐的黄金均衡配比',
      cpuCount: balancedCpu,
      memoryGb: balancedMemGb,
      memoryBytes: balancedMemGb * GIB,
      diskGb: balancedDiskGb,
      diskSizeBytes: balancedDiskGb * GIB,
    },
    {
      id: 'performance',
      label: '🚀 高性能',
      description: '更多核数与内存，适合并行编译/重型桌面任务',
      cpuCount: perfCpu,
      memoryGb: perfMemGb,
      memoryBytes: perfMemGb * GIB,
      diskGb: perfDiskGb,
      diskSizeBytes: perfDiskGb * GIB,
    },
  ];

  const cpuOptions = uniqueSortedNumbers([
    ...DEFAULT_CPU_CANDIDATES.filter((c) => c >= minCpu && c <= maxCpu),
    minCpu,
    balancedCpu,
    ecoCpu,
    perfCpu,
  ]);
  const memoryGbOptions = uniqueSortedNumbers([
    ...DEFAULT_MEMORY_GB_CANDIDATES.filter((m) => m >= minMemoryGb && m <= maxMemoryGb),
    minMemoryGb,
    balancedMemGb,
    ecoMemGb,
    perfMemGb,
  ]);
  const diskGbOptions = uniqueSortedNumbers([
    ...DEFAULT_DISK_GB_CANDIDATES.filter((d) => d >= minDiskGb && d <= maxDiskGb),
    balancedDiskGb,
    ecoDiskGb,
    perfDiskGb,
  ]);

  return {
    presets,
    cpuOptions,
    memoryGbOptions,
    diskGbOptions,
    minCpu,
    maxCpu,
    minMemoryGb,
    maxMemoryGb,
    minDiskGb,
    maxDiskGb,
  };
}

/**
 * Matches `(cpuCount, memoryGb, diskGb)` against generated presets, preferring `preferredPreset` if it matches.
 */
export function matchVmConfigPreset(
  cfg: { cpuCount: number; memoryGb: number; diskGb: number },
  presets: readonly VmPresetOption[],
  preferredPreset?: VmPresetKey,
): VmConfigPresetId {
  if (preferredPreset) {
    const p = presets.find((item) => item.id === preferredPreset);
    if (p && p.cpuCount === cfg.cpuCount && p.memoryGb === cfg.memoryGb && p.diskGb === cfg.diskGb) {
      return p.id;
    }
  }
  // Prefer 'balanced' first when tiers overlap (e.g. 8 GB Mac), then 'eco', then 'performance'
  const order: VmPresetKey[] = ['balanced', 'eco', 'performance'];
  for (const key of order) {
    const p = presets.find((item) => item.id === key);
    if (p && p.cpuCount === cfg.cpuCount && p.memoryGb === cfg.memoryGb && p.diskGb === cfg.diskGb) {
      return p.id;
    }
  }
  return 'custom';
}

/**
 * Strictly validates and clamps untrusted renderer VM config input (`preset` or `{ cpuCount, memoryGb, diskGb }`)
 * against host hardware & restore-image bounds (#123 #2). Never trusts raw numeric input.
 */
export function validateVmCustomConfig(
  input: {
    preset?: unknown;
    cpuCount?: unknown;
    memoryGb?: unknown;
    diskGb?: unknown;
  },
  profile: VmHostProfile | null | undefined,
  restoreImage?: VmRestoreImageInfo | null,
  plan?: VmAutoPlan | null,
): VmSelectedConfig {
  const options = buildVmConfigOptions(profile, plan, restoreImage);
  const balanced = options.presets.find((p) => p.id === 'balanced') ?? options.presets[0]!;

  const requestedPreset: VmPresetKey | undefined =
    input.preset === 'eco' || input.preset === 'balanced' || input.preset === 'performance'
      ? input.preset
      : undefined;

  if (requestedPreset) {
    const matched = options.presets.find((p) => p.id === requestedPreset) ?? balanced;
    return {
      preset: matched.id,
      cpuCount: matched.cpuCount,
      memoryGb: matched.memoryGb,
      memoryBytes: matched.memoryBytes,
      diskGb: matched.diskGb,
      diskSizeBytes: matched.diskSizeBytes,
    };
  }

  const rawCpu = typeof input.cpuCount === 'number' && Number.isFinite(input.cpuCount) ? input.cpuCount : balanced.cpuCount;
  const rawMem = typeof input.memoryGb === 'number' && Number.isFinite(input.memoryGb) ? input.memoryGb : balanced.memoryGb;
  const rawDisk = typeof input.diskGb === 'number' && Number.isFinite(input.diskGb) ? input.diskGb : balanced.diskGb;

  const cpuCount = clampInt(rawCpu, options.minCpu, options.maxCpu);
  const memoryGb = clampInt(rawMem, options.minMemoryGb, options.maxMemoryGb);
  const diskGb = clampInt(rawDisk, options.minDiskGb, options.maxDiskGb);

  const preset = matchVmConfigPreset({ cpuCount, memoryGb, diskGb }, options.presets);
  return {
    preset,
    cpuCount,
    memoryGb,
    memoryBytes: memoryGb * GIB,
    diskGb,
    diskSizeBytes: diskGb * GIB,
  };
}

/**
 * Returns an amber warning when the chosen sparse disk cap is below the practical 32 GB floor (#130).
 */
export function getVmDiskWarning(diskGb: number): string | null {
  if (!Number.isFinite(diskGb) || diskGb >= RECOMMENDED_MIN_DISK_GB) {
    return null;
  }
  return '低于 32 GB 可能因 macOS 系统本体（约 20 GB）+ 安装临时空间导致安装失败或开机报空间不足；稀疏盘按实际写入占用，设 32–48 GB 也不会白占宿主机空间。';
}

/**
 * Determines which VM config fields are editable in the current lifecycle state:
 * - Not installed (`not_installed` / `error`): `'all'` (CPU + RAM + sparse disk)
 * - Installed & `stopped`: `'cpu_mem_only'` (CPU + RAM editable; sparse disk locked)
 * - Installing / running / paused / suspended / transitioning: `'locked'`
 */
export function computeVmConfigEditMode(
  state: VmLifecycleState,
  installed: boolean,
  hasSavedState = false,
): VmConfigEditMode {
  if (!installed) {
    return state === 'not_installed' || state === 'error' ? 'all' : 'locked';
  }
  if (hasSavedState) {
    return 'locked';
  }
  return state === 'stopped' ? 'cpu_mem_only' : 'locked';
}

/**
 * Safely and atomically updates ONLY `cpuCount` and `memoryBytes` inside `<vmDir>/vm-config.json`
 * when the VM is installed and stopped (#123 #2).
 * Enforces: non-symlink directory, `O_NOFOLLOW` + `fstat` regular owned `<= 64 KiB` file,
 * preserves all other fields (including `diskSizeBytes`), atomic `0o600` temp file + `fsync` + `rename`.
 */
export function updateVmBundleConfigOnDisk(
  vmDir: string,
  patch: {
    cpuCount?: number;
    memoryBytes?: number;
    audioOutputEnabled?: boolean;
    microphoneEnabled?: boolean;
  },
): {
  cpuCount: number;
  memoryBytes: number;
  diskSizeBytes: number;
  audioOutputEnabled: boolean;
  microphoneEnabled: boolean;
} {
  if (patch.cpuCount !== undefined && !Number.isFinite(patch.cpuCount)) {
    throw new Error('Refusing non-finite VM CPU configuration');
  }
  if (patch.memoryBytes !== undefined && !Number.isFinite(patch.memoryBytes)) {
    throw new Error('Refusing non-finite VM memory configuration');
  }
  const dirSt = fs.lstatSync(vmDir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new Error(`Refusing unsafe symlink or non-directory VM bundle path: ${vmDir}`);
  }
  if (typeof process.getuid === 'function' && dirSt.uid !== process.getuid()) {
    throw new Error(`VM bundle directory is not owned by current user: ${vmDir}`);
  }

  const cfgPath = path.join(vmDir, 'vm-config.json');
  let readFd: number | null = null;
  let existingObj: Record<string, unknown>;
  try {
    readFd = fs.openSync(cfgPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(readFd);
    if (!st.isFile()) {
      throw new Error(`vm-config.json is not a regular file: ${cfgPath}`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`vm-config.json is not owned by current user: ${cfgPath}`);
    }
    if (st.size > 64 * 1024) {
      throw new Error(`vm-config.json exceeds 64 KiB safety limit: ${cfgPath}`);
    }
    const parsed = JSON.parse(fs.readFileSync(readFd, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('vm-config.json must contain a JSON object');
    }
    existingObj = parsed as Record<string, unknown>;
  } finally {
    if (readFd !== null) {
      try { fs.closeSync(readFd); } catch {}
    }
  }

  const existingCpu =
    typeof existingObj.cpuCount === 'number' && Number.isFinite(existingObj.cpuCount)
      ? existingObj.cpuCount
      : 4;
  const existingMem =
    typeof existingObj.memoryBytes === 'number' && Number.isFinite(existingObj.memoryBytes)
      ? existingObj.memoryBytes
      : 6 * GIB;
  const existingAudio =
    typeof existingObj.audioOutputEnabled === 'boolean' ? existingObj.audioOutputEnabled : true;
  const existingMic =
    typeof existingObj.microphoneEnabled === 'boolean' ? existingObj.microphoneEnabled : false;

  const cpuCount = Math.max(2, Math.round(patch.cpuCount ?? existingCpu));
  const memoryBytes = Math.max(4 * GIB, Math.round(patch.memoryBytes ?? existingMem));
  const audioOutputEnabled =
    typeof patch.audioOutputEnabled === 'boolean' ? patch.audioOutputEnabled : existingAudio;
  const microphoneEnabled =
    typeof patch.microphoneEnabled === 'boolean' ? patch.microphoneEnabled : existingMic;

  const nextObj: Record<string, unknown> = {
    ...existingObj,
    cpuCount,
    memoryBytes,
    audioOutputEnabled,
    microphoneEnabled,
  };
  const payload = JSON.stringify(nextObj, null, 2) + '\n';

  const tmpName = `.vm-config.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(vmDir, tmpName);
  let writeFd: number | null = null;
  try {
    writeFd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    fs.writeFileSync(writeFd, payload, 'utf8');
    fs.fchmodSync(writeFd, 0o600);
    fs.fsyncSync(writeFd);
    fs.closeSync(writeFd);
    writeFd = null;

    const preRename = fs.lstatSync(cfgPath);
    if (preRename.isSymbolicLink() || !preRename.isFile()) {
      throw new Error(`Refusing to overwrite symlink or non-regular file: ${cfgPath}`);
    }
    if (typeof process.getuid === 'function' && preRename.uid !== process.getuid()) {
      throw new Error(`Refusing to overwrite foreign-owned vm-config.json: ${cfgPath}`);
    }
    fs.renameSync(tmpPath, cfgPath);
  } catch (err) {
    if (writeFd !== null) {
      try { fs.closeSync(writeFd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }

  const diskSizeBytes =
    typeof existingObj.diskSizeBytes === 'number' && existingObj.diskSizeBytes > 0
      ? existingObj.diskSizeBytes
      : 0;
  return { cpuCount, memoryBytes, diskSizeBytes, audioOutputEnabled, microphoneEnabled };
}

export const GUEST_APFS_RESIZE_COMMAND =
  "sudo diskutil apfs resizeContainer $(diskutil info / | awk '/APFS Physical Store/{print $NF}') 0\ndf -h /";

const DISK_EXPAND_CANDIDATES_GB = [40, 48, 64, 80, 96, 128, 192, 256, 384, 512] as const;

/**
 * Returns strictly larger standard sparse-disk expansion targets (`> currentDiskGb`, `<= MAX_DISK_GB`).
 */
export function computeDiskExpandOptions(currentDiskGb: number): number[] {
  const cur = Number.isFinite(currentDiskGb) ? Math.max(MIN_DISK_GB, Math.round(currentDiskGb)) : MIN_DISK_GB;
  if (cur >= MAX_DISK_GB) return [];
  const filtered = DISK_EXPAND_CANDIDATES_GB.filter((gb) => gb > cur && gb <= MAX_DISK_GB);
  return filtered.length > 0 ? [...filtered] : [MAX_DISK_GB];
}

export interface VmDiskExpandResult {
  previousBytes: number;
  newBytes: number;
  previousGb: number;
  newGb: number;
  recoveryRelocated: boolean;
  freedGapBytes: number;
}

/**
 * Losslessly expands an installed, cleanly stopped VM's sparse APFS `disk.img` (grow-only, zero extra
 * physical block allocation), automatically relocates any trailing `Apple_APFS_Recovery` partition to
 * the 4 KiB-aligned tail of the disk (solving macOS guest `-69519`), and atomically updates `diskSizeBytes`
 * in `vm-config.json` (#171 / #176).
 *
 * When `opts.allowRelocateOnly` is `true`, allows relocating a stuck `Apple_APFS_Recovery` partition on
 * an already-expanded disk without increasing the disk size further.
 */
export function expandVmSparseDiskOnDisk(
  vmDir: string,
  targetDiskGb: number,
  opts?: { allowRelocateOnly?: boolean },
): VmDiskExpandResult {
  const allowRelocateOnly = Boolean(opts?.allowRelocateOnly);
  if (
    typeof targetDiskGb !== 'number' ||
    !Number.isFinite(targetDiskGb) ||
    !Number.isInteger(targetDiskGb) ||
    targetDiskGb <= 0 ||
    targetDiskGb > MAX_DISK_GB
  ) {
    throw new Error(`扩容目标容量必须为 1–${MAX_DISK_GB} GB 的正整数`);
  }

  const dirSt = fs.lstatSync(vmDir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new Error(`Refusing unsafe symlink or non-directory VM bundle path: ${vmDir}`);
  }
  if (typeof process.getuid === 'function' && dirSt.uid !== process.getuid()) {
    throw new Error(`VM bundle directory is not owned by current user: ${vmDir}`);
  }

  // Refuse if state.vzsave exists (even as symlink!)
  const savePath = path.join(vmDir, 'state.vzsave');
  let saveExists = false;
  try {
    fs.lstatSync(savePath);
    saveExists = true;
  } catch (err) {
    if (!err || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  if (saveExists) {
    throw new Error('检测到挂起状态文件 state.vzsave，请先恢复并正常关机后再扩容虚拟磁盘');
  }

  const diskPath = path.join(vmDir, 'disk.img');
  const auxPath = path.join(vmDir, 'AuxiliaryStorage.img');
  const cfgPath = path.join(vmDir, 'vm-config.json');

  for (const [label, p] of [
    ['disk.img', diskPath],
    ['AuxiliaryStorage.img', auxPath],
    ['vm-config.json', cfgPath],
  ] as const) {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing symlink or non-regular ${label}: ${p}`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`${label} is not owned by current user: ${p}`);
    }
  }

  // Validate & parse vm-config.json BEFORE mutating disk.img so malformed config never leaves half-updated state
  let cfgReadFd: number | null = null;
  let existingCfg: Record<string, unknown>;
  try {
    cfgReadFd = fs.openSync(cfgPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(cfgReadFd);
    if (!st.isFile()) {
      throw new Error(`vm-config.json is not a regular file: ${cfgPath}`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`vm-config.json is not owned by current user: ${cfgPath}`);
    }
    if (st.size > 64 * 1024) {
      throw new Error(`vm-config.json exceeds 64 KiB safety limit: ${cfgPath}`);
    }
    const parsed = JSON.parse(fs.readFileSync(cfgReadFd, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('vm-config.json must contain a JSON object');
    }
    existingCfg = parsed as Record<string, unknown>;
  } finally {
    if (cfgReadFd !== null) {
      try { fs.closeSync(cfgReadFd); } catch {}
    }
  }

  // Exact 512-byte aligned target byte size
  const requestedBytes = Math.trunc(targetDiskGb) * GIB;
  let previousBytes = 0;
  let finalBytes = requestedBytes;
  let recoveryRelocated = false;
  let freedGapBytes = 0;

  let diskFd: number | null = null;
  try {
    diskFd = fs.openSync(diskPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(diskFd);
    if (!st.isFile()) {
      throw new Error(`disk.img is not a regular file: ${diskPath}`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`disk.img is not owned by current user: ${diskPath}`);
    }
    previousBytes = st.size;

    if (allowRelocateOnly) {
      finalBytes = previousBytes;
      const reloc = relocateTrailingRecoveryPartitionInFd(diskFd, previousBytes);
      if (!reloc.relocated) {
        throw new Error('当前虚拟磁盘的恢复分区已在盘尾或无需迁移');
      }
      recoveryRelocated = true;
      freedGapBytes = reloc.freedGapBytes;
    } else {
      if (requestedBytes <= previousBytes) {
        throw new Error(
          `仅支持无损扩容：目标容量 (${targetDiskGb} GB) 必须严格大于当前磁盘容量 (${Math.round(previousBytes / GIB)} GB)`,
        );
      }
      finalBytes = requestedBytes;
      fs.ftruncateSync(diskFd, finalBytes);
      fs.fsyncSync(diskFd);
      const reloc = relocateTrailingRecoveryPartitionInFd(diskFd, finalBytes);
      recoveryRelocated = reloc.relocated;
      freedGapBytes = reloc.freedGapBytes;
    }
  } finally {
    if (diskFd !== null) {
      try { fs.closeSync(diskFd); } catch {}
    }
  }

  // Atomically persist diskSizeBytes into vm-config.json (0600, O_EXCL | O_NOFOLLOW)
  const nextCfg: Record<string, unknown> = {
    ...existingCfg,
    diskSizeBytes: finalBytes,
  };
  const payload = JSON.stringify(nextCfg, null, 2) + '\n';
  const tmpName = `.vm-config.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(vmDir, tmpName);
  let cfgWriteFd: number | null = null;
  try {
    cfgWriteFd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    fs.writeFileSync(cfgWriteFd, payload, 'utf8');
    fs.fchmodSync(cfgWriteFd, 0o600);
    fs.fsyncSync(cfgWriteFd);
    fs.closeSync(cfgWriteFd);
    cfgWriteFd = null;

    const preRename = fs.lstatSync(cfgPath);
    if (preRename.isSymbolicLink() || !preRename.isFile()) {
      throw new Error(`Refusing to overwrite symlink or non-regular file: ${cfgPath}`);
    }
    if (typeof process.getuid === 'function' && preRename.uid !== process.getuid()) {
      throw new Error(`Refusing to overwrite foreign-owned vm-config.json: ${cfgPath}`);
    }
    fs.renameSync(tmpPath, cfgPath);
  } catch (err) {
    if (cfgWriteFd !== null) {
      try { fs.closeSync(cfgWriteFd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }

  return {
    previousBytes,
    newBytes: finalBytes,
    previousGb: Math.round(previousBytes / GIB),
    newGb: Math.round(finalBytes / GIB),
    recoveryRelocated,
    freedGapBytes,
  };
}

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VmDockFramePayload {
  docked: boolean;
  visible: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  pinnedOnTop: boolean;
  compactCard?: boolean;
}

export interface GlassViewportInsets {
  borderPx: number;
  topbarPx: number;
  footerPx: number;
}

export const DEFAULT_GLASS_VIEWPORT_INSETS: Readonly<GlassViewportInsets> = Object.freeze({
  borderPx: 4,
  topbarPx: 74,
  footerPx: 30,
});

/**
 * Pure screen-coordinate viewport calculator for docking `batonpass-vmhost` seamlessly inside
 * `GlassWindowHost`'s viewport slot (Electron DIP screen coords, primary-display top-left origin, #154).
 * Returns `null` for non-finite or collapsed window bounds.
 */
export function computeVmDockScreenRect(
  contentBounds: ScreenRect | null | undefined,
  insets: GlassViewportInsets = DEFAULT_GLASS_VIEWPORT_INSETS,
): ScreenRect | null {
  if (!contentBounds) return null;
  const { x, y, width, height } = contentBounds;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  const innerW = Math.round(width - insets.borderPx * 2);
  const innerH = Math.round(height - insets.topbarPx - insets.footerPx - insets.borderPx);
  if (innerW < 160 || innerH < 120) {
    return null;
  }
  return {
    x: Math.round(x + insets.borderPx),
    y: Math.round(y + insets.topbarPx),
    width: innerW,
    height: innerH,
  };
}

/**
 * Pure Electron DIP (primary top-left origin) -> macOS Cocoa `NSRect` (primary bottom-left origin)
 * coordinate conversion matching `GlassPanel.swift` (`cocoaY = primaryScreenHeight - (y + height)`).
 */
export function electronDipRectToCocoaRect(
  rect: ScreenRect,
  primaryScreenHeight: number,
): ScreenRect | null {
  if (
    !Number.isFinite(primaryScreenHeight) ||
    primaryScreenHeight <= 0 ||
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < 160 ||
    rect.height < 120
  ) {
    return null;
  }
  return {
    x: rect.x,
    y: primaryScreenHeight - (rect.y + rect.height),
    width: rect.width,
    height: rect.height,
  };
}

/**
 * Stage 5B-UX (#315): Pure top-right live mini-card layout inside the Glass viewport when the
 * inline Process Tree view is open (shrinks docked VZVirtualMachineView cleanly without Guest
 * display reconfiguration).
 */
export function computeCompactLiveCardRect(viewport: ScreenRect): ScreenRect {
  const width = Math.max(220, Math.min(312, Math.round(viewport.width * 0.28)));
  const height = Math.max(140, Math.round(width * 0.625));
  const x = Math.round(viewport.x + viewport.width - width - 16);
  const y = Math.round(viewport.y + 16);
  return { x, y, width, height };
}

/**
 * Pure helper computing the exact `vm.set_dock_frame` payload from host glass surface & display mode (#154/#315).
 */
export function buildVmDockFramePayload(ctx: {
  docked: boolean;
  activeSurface: 'web' | 'macos';
  displayMode: 'full' | 'mini' | 'hidden';
  viewport: ScreenRect | null;
  pinnedOnTop: boolean;
  processTreeOpen?: boolean;
}): VmDockFramePayload {
  const fallback: ScreenRect = ctx.viewport ?? { x: 120, y: 120, width: 960, height: 640 };
  if (!ctx.docked) {
    return {
      docked: false,
      visible: true,
      x: fallback.x,
      y: fallback.y,
      width: Math.max(160, fallback.width),
      height: Math.max(120, fallback.height),
      pinnedOnTop: ctx.pinnedOnTop,
      compactCard: false,
    };
  }
  const visible =
    ctx.displayMode === 'full' && ctx.activeSurface === 'macos' && ctx.viewport !== null;
  const compactCard = Boolean(visible && ctx.processTreeOpen && ctx.viewport);
  const rect = compactCard && ctx.viewport ? computeCompactLiveCardRect(ctx.viewport) : fallback;
  return {
    docked: true,
    visible,
    x: rect.x,
    y: rect.y,
    width: Math.max(160, rect.width),
    height: Math.max(120, rect.height),
    pinnedOnTop: ctx.pinnedOnTop,
    compactCard,
  };
}

export interface VmTakeoverUiState {
  frameState: 'Agent' | 'Human' | 'Paused';
  pillText: string;
  pillState: string;
  canTakeover: boolean;
  canHandoff: boolean;
}

/**
 * Pure UI state derivation for the 🖥 macOS tab's unified Takeover / Handoff buttons & glass border (#164).
 */
export function computeVmTakeoverUiState(
  vmState: VmLifecycleState,
  humanTakeover: boolean,
): VmTakeoverUiState {
  if (vmState === 'running') {
    if (humanTakeover) {
      return {
        frameState: 'Human',
        pillText: '○ YOU',
        pillState: 'human',
        canTakeover: false,
        canHandoff: true,
      };
    }
    return {
      frameState: 'Agent',
      pillText: '● AGENT',
      pillState: 'running',
      canTakeover: true,
      canHandoff: false,
    };
  }
  if (vmState === 'paused') {
    if (humanTakeover) {
      return {
        frameState: 'Human',
        pillText: '○ YOU · 已冻结',
        pillState: 'human',
        canTakeover: false,
        canHandoff: true,
      };
    }
    return {
      frameState: 'Paused',
      pillText: '⏸ PAUSED',
      pillState: 'paused',
      canTakeover: true,
      canHandoff: true,
    };
  }
  const inactiveLabels: Record<string, string> = {
    not_installed: '○ 未部署',
    downloading: '⬇ 下载镜像中…',
    installing: '⚙ 安装中…',
    stopped: '⏹ 已关机',
    starting: '⟳ 启动中…',
    suspending: '💤 挂起中…',
    suspended: '💤 已挂起',
    error: '⚠ 异常',
  };
  return {
    frameState: 'Agent',
    pillText: inactiveLabels[vmState] ?? vmState,
    pillState: vmState,
    canTakeover: false,
    canHandoff: false,
  };
}

export const RESERVED_VM_SYSTEM_MOUNT_NAMES = RESERVED_SYSTEM_MOUNT_NAMES;

export interface ObservedHandoffRecordResult {
  recordedCount: number;
  failedCount: number;
  errorMessages: string[];
  warningMessage: string | null;
}

/**
 * M0-2 (#342): Records observed human edits captured during handoff strictly with
 * `provenance: 'system_observed'` and `status: 'observed'` (NEVER `'confirmed'`),
 * and NEVER swallows persistence errors — surfaces explicit `"这次修改未写入交接记录"` warning.
 */
export function recordObservedHandoffEdits(params: {
  edits: readonly string[];
  branchId: string;
  anchorNodeId: string | null;
  workspaceRevision?: number;
  deltaVersion: number;
  recordDecision: (input: {
    source: 'human_edit';
    provenance: 'system_observed';
    summary: string;
    branchId: string;
    anchorNodeId?: string | null;
    workspaceRevision?: number;
    scope: 'this_branch';
    status: 'observed';
    evidence: string;
  }) => unknown;
}): ObservedHandoffRecordResult {
  let recordedCount = 0;
  let failedCount = 0;
  const errorMessages: string[] = [];
  for (const edit of params.edits) {
    try {
      params.recordDecision({
        source: 'human_edit',
        provenance: 'system_observed',
        summary: edit,
        branchId: params.branchId,
        anchorNodeId: params.anchorNodeId,
        workspaceRevision: params.workspaceRevision,
        scope: 'this_branch',
        status: 'observed',
        evidence: `deltaVersion=${params.deltaVersion}`,
      });
      recordedCount += 1;
    } catch (err) {
      failedCount += 1;
      errorMessages.push(err instanceof Error ? err.message : String(err));
    }
  }
  const warningMessage =
    failedCount > 0
      ? `⚠️ 这次修改未写入交接记录（${failedCount} 项持久化失败${errorMessages[0] ? `：${errorMessages[0]}` : ''}）`
      : null;
  return {
    recordedCount,
    failedCount,
    errorMessages,
    warningMessage,
  };
}

/**
 * Returns true if `mountName` collides with a BatonPass reserved system mount name
 * (`BatonPass Inbox`, `BatonPass Tools`, or an explicit `extraReserved` system mount name).
 */
export function isReservedVmSystemMountName(mountName: string, extraReserved?: string): boolean {
  if (typeof mountName !== 'string') return false;
  if (isReservedSystemMountName(mountName)) return true;
  const norm = mountName.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!norm) return false;
  if (extraReserved) {
    const extraNorm = extraReserved.trim().toLowerCase().replace(/\s+/g, ' ');
    if (extraNorm && norm === extraNorm) return true;
  }
  return false;
}

/**
 * Canonical realpath comparison to determine whether a folder grant points to the host-owned
 * system `BatonPass Inbox` directory (never relies on display `mountName` alone; Codex M0-5).
 */
export function isSystemInboxGrantPath(hostPath: string, systemInboxDir: string): boolean {
  const rawA = typeof hostPath === 'string' ? hostPath.trim() : '';
  const rawB = typeof systemInboxDir === 'string' ? systemInboxDir.trim() : '';
  if (!rawA || !rawB) return false;
  const canonicalize = (p: string): string => {
    const resolved = path.resolve(p);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  const a = canonicalize(rawA);
  const b = canonicalize(rawB);
  return process.platform === 'darwin' || process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/**
 * Merges active user-authorized folder shares with the private `BatonPass Inbox` (`readOnly: false`)
 * for boot-time `--folders-json` and live `vm.set_folders` syncs (#249 / Codex M0-5).
 *
 * Security invariant (M0-5): strips any user share whose `mountName` collides with reserved
 * system mount names (`BatonPass Inbox`, `BatonPass Tools`, or `inboxMountName`) so a user folder
 * can NEVER crowd out the system Inbox or impersonate `BatonPass Tools`.
 */
export function buildInitialVmFolders(
  activeShares: readonly ActiveVmFolderShare[],
  inboxDir?: string | null,
  inboxMountName = 'BatonPass Inbox',
): ActiveVmFolderShare[] {
  const trimmedInbox = typeof inboxDir === 'string' ? inboxDir.trim() : '';
  const out: ActiveVmFolderShare[] = [];
  for (const s of activeShares) {
    if (isReservedVmSystemMountName(s.mountName, inboxMountName)) {
      continue;
    }
    if (trimmedInbox && isSystemInboxGrantPath(s.hostPath, trimmedInbox)) {
      continue;
    }
    out.push({
      mountName: s.mountName,
      hostPath: s.hostPath,
      readOnly: Boolean(s.readOnly),
    });
  }
  if (trimmedInbox) {
    out.push({
      mountName: inboxMountName,
      hostPath: trimmedInbox,
      readOnly: false,
    });
  }
  return out;
}

export type VmMoreMenuActionId =
  | 'open_timeline'
  | 'mark_here'
  | 'create_checkpoint'
  | 'toggle_trajectory_recording'
  | 'export_trajectory_jsonl'
  | 'spatial_tool_allow'
  | 'spatial_tool_deny'
  | 'spatial_clear'
  | 'membrane_drop_picker'
  | 'send_clipboard'
  | 'open_studio'
  | 'open_handoff'
  | 'open_collab_desk'
  | 'pause_vm'
  | 'resume_vm'
  | 'suspend_vm'
  | 'detach_vm'
  | 'redock_vm'
  | 'restart_vm'
  | 'toggle_microphone'
  | 'show_guest_agent_guide';

export type VmMoreMenuItemSpec =
  | { type: 'separator' }
  | {
      type: 'header';
      label: string;
    }
  | {
      type: 'normal' | 'checkbox';
      label: string;
      action: VmMoreMenuActionId;
      enabled: boolean;
      checked?: boolean;
    };

export interface VmMoreMenuBuildContext {
  state: VmLifecycleState;
  docked: boolean;
  guestConnected: boolean;
  guestPermsReady: boolean;
  spatialTool: VmSpatialToolKind;
  spatialFenceCount: number;
  spatialDirectiveCount: number;
  membraneDropCount: number;
  activeFolderCount: number;
  folderChangedCount: number;
  timelineStepCount?: number;
  timelineCheckpointCount?: number;
  trajectoryRecordingEnabled?: boolean;
  trajectoryRecordingStatus?: 'off' | 'on' | 'pending_stop' | 'unknown';
  hasPendingRewind?: boolean;
  recoveryRequired?: boolean;
  audioOutputEnabled?: boolean;
  microphoneEnabled?: boolean;
  micPermission?: VmMicPermissionStatus;
}

/**
 * Pure declarative menu builder for the native macOS `⋯` Glass toolbar popup menu (#249 / #271).
 * Renders at `NSPopUpMenuWindowLevel` (101) strictly above the docked native VM `GlassPanel` (level 4).
 */
export function buildVmMoreMenuItems(ctx: VmMoreMenuBuildContext): VmMoreMenuItemSpec[] {
  const isRunning = ctx.state === 'running';
  const isPaused = ctx.state === 'paused';
  const isRunningOrPaused = isRunning || isPaused;
  const totalSpatial = Math.max(0, ctx.spatialFenceCount) + Math.max(0, ctx.spatialDirectiveCount);
  const folderCount = Math.max(0, Math.floor(ctx.activeFolderCount));
  const changedCount = Math.max(0, Math.floor(ctx.folderChangedCount));
  const dropCount = Math.max(0, Math.floor(ctx.membraneDropCount));
  const stepCount = Math.max(0, Math.floor(ctx.timelineStepCount ?? 0));
  const checkpointCount = Math.max(0, Math.floor(ctx.timelineCheckpointCount ?? 0));
  const recordingEnabled = Boolean(ctx.trajectoryRecordingEnabled);
  const recordingStatus =
    ctx.trajectoryRecordingStatus ?? (recordingEnabled ? 'on' : 'off');
  const hasPendingRewind = Boolean(ctx.hasPendingRewind);
  const recoveryRequired = Boolean(ctx.recoveryRequired);

  const timelineStats =
    stepCount > 0 || checkpointCount > 0 ? ` (${stepCount} 步 · ${checkpointCount} 检查点)` : '';
  const timelineOpenLabel = recoveryRequired
    ? '⛔ 打开协作过程树与倒带…（需人工恢复核对）'
    : hasPendingRewind
      ? '🌳 打开协作过程树与倒带…（待确认）'
      : `🌳 打开协作过程树与倒带…${timelineStats}`;

  const recordingLabel =
    recordingStatus === 'pending_stop'
      ? '⏳ 正在确认停止轨迹录制…'
      : recordingStatus === 'unknown'
        ? recordingEnabled
          ? '⚠️ 录制操作轨迹（Guest 未确认）'
          : '⚠️ 宿主机已停收，Guest 未确认停录'
        : '⏺ 录制操作轨迹（人类示范 / CUA）';

  const guestGuideLabel = !ctx.guestConnected
    ? '⚪ 安装 Guest Agent 指引…'
    : ctx.guestPermsReady
      ? '🟢 Guest Agent 状态与权限…'
      : '🟡 补齐 Guest Agent 权限指引…';

  const items: VmMoreMenuItemSpec[] = [
    // Group 0: Operation Timeline, 1-Shot Demonstration & Synchronized Rewind (Wave 4 #271)
    { type: 'header', label: '时间轴与示范' },
    {
      type: 'normal',
      label: timelineOpenLabel,
      action: 'open_timeline',
      enabled: true,
    },
    {
      type: 'normal',
      label: '📍 标在这里（零暂停书签）',
      action: 'mark_here',
      enabled: isRunningOrPaused,
    },
    {
      type: 'normal',
      label: '📸 立即记录检查点',
      action: 'create_checkpoint',
      enabled: isRunningOrPaused && !recoveryRequired,
    },
    {
      type: 'checkbox',
      label: recordingLabel,
      action: 'toggle_trajectory_recording',
      enabled: recordingStatus !== 'pending_stop',
      checked: recordingEnabled,
    },
    {
      type: 'normal',
      label: '📄 导出轨迹 JSONL…',
      action: 'export_trajectory_jsonl',
      enabled: stepCount > 0 || checkpointCount > 0,
    },
    { type: 'separator' },

    // Group 1: Visual Geofence & Spatial Steering
    { type: 'header', label: '空间电子围栏' },
    {
      type: 'checkbox',
      label: '🚧 绘制绿区（允许工作区）',
      action: 'spatial_tool_allow',
      enabled: isRunning,
      checked: ctx.spatialTool === 'allowFence',
    },
    {
      type: 'checkbox',
      label: '⛔ 绘制红区（物理禁触区）',
      action: 'spatial_tool_deny',
      enabled: isRunning,
      checked: ctx.spatialTool === 'denyFence',
    },
    {
      type: 'normal',
      label: totalSpatial > 0 ? `✕ 清除全部围栏与指引 (${totalSpatial})` : '✕ 清除全部围栏与指引',
      action: 'spatial_clear',
      enabled: isRunning && totalSpatial > 0,
    },
    { type: 'separator' },

    // Group 2: Permeable File Membrane, Clipboard & Shared Folders
    { type: 'header', label: '文件与剪贴板' },
    {
      type: 'normal',
      label: dropCount > 0 ? `📥 投喂文件到沙盒…（${dropCount} 待确认）` : '📥 投喂文件到沙盒…',
      action: 'membrane_drop_picker',
      enabled: isRunningOrPaused,
    },
    {
      type: 'normal',
      label: '📋 发送宿主机剪贴板到虚拟机',
      action: 'send_clipboard',
      enabled: isRunningOrPaused && ctx.guestConnected,
    },
    {
      type: 'normal',
      label:
        changedCount > 0
          ? `📁 管理共享文件夹 (${folderCount}) · ${changedCount} 改动…`
          : `📁 管理共享文件夹 (${folderCount})…`,
      action: 'open_studio',
      enabled: true,
    },
    {
      type: 'normal',
      label: changedCount > 0 ? `🤝 交接摘要 (${changedCount})…` : '🤝 文件夹交接摘要…',
      action: 'open_handoff',
      enabled: changedCount > 0,
    },
    {
      type: 'normal',
      label: '🤝 宿主协作台（M1–M3）…',
      action: 'open_collab_desk',
      enabled: true,
    },
    { type: 'separator' },

    // Group 3: VM Lifecycle & Window Controls
    { type: 'header', label: '虚拟机控制' },
    isPaused
      ? {
          type: 'normal',
          label: '▶ 恢复运行虚拟 macOS',
          action: 'resume_vm',
          enabled: true,
        }
      : {
          type: 'normal',
          label: '⏸ 冻结虚拟 macOS',
          action: 'pause_vm',
          enabled: isRunning,
        },
    {
      type: 'normal',
      label: '💤 挂起保存内存',
      action: 'suspend_vm',
      enabled: isRunningOrPaused,
    },
    ctx.docked
      ? {
          type: 'normal',
          label: '↗ 独立弹出窗口',
          action: 'detach_vm',
          enabled: isRunningOrPaused,
        }
      : {
          type: 'normal',
          label: '↙ 贴回主玻璃窗',
          action: 'redock_vm',
          enabled: isRunningOrPaused,
        },
    ...(isRunningOrPaused
      ? [
          {
            type: 'normal' as const,
            label: guestGuideLabel,
            action: 'show_guest_agent_guide' as const,
            enabled: true,
          },
        ]
      : []),
    {
      type: 'normal',
      label: '🔄 重启虚拟 macOS',
      action: 'restart_vm',
      enabled: isRunningOrPaused,
    },
    {
      type: 'checkbox',
      label:
        ctx.microphoneEnabled === true
          ? ctx.micPermission === 'denied' || ctx.micPermission === 'restricted'
            ? '🎙 虚拟麦克风：已开启（⚠️ 宿主机未授权，点此管理）'
            : '🎙 虚拟麦克风：已开启（重启 VM 生效）'
          : '🎙 虚拟麦克风：已关闭（下次启动生效）',
      action: 'toggle_microphone',
      enabled: true,
      checked: ctx.microphoneEnabled === true,
    },
    {
      type: 'normal',
      label: '⚙️ 隔离 macOS 设置与快照…',
      action: 'open_studio',
      enabled: true,
    },
  ];
  return items;
}

const NOISY_CHECKPOINT_BASENAME_RE =
  /^(?:\.DS_Store|\.localized|Thumbs\.db|Desktop\.ini|\._.*|~\$.*|\.~lock\..*#|\.#.*|#.*#|4913|.*~|.*\.(?:swp|swo|swx|swn|tmp|temp|part|crdownload|download)|.*\.sb-[0-9a-f-]+)$/i;

/**
 * Returns true if a relative path inside a shared folder is OS/editor transient noise
 * (e.g. `.DS_Store`, `.git/*`, Office `~$*`, LibreOffice `.~lock.*#`, Vim `*.swp`, atomic temp files)
 * that should NEVER trigger an automatic content-dirty timeline checkpoint.
 */
export function isNoisyAutoCheckpointPath(relativePath: string | null | undefined): boolean {
  if (typeof relativePath !== 'string') return true;
  const normalized = relativePath.trim().replaceAll('\\', '/');
  if (!normalized) return true;
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return true;
  if (segments.some((seg) => seg === '.git')) return true;
  const base = segments[segments.length - 1]!;
  return NOISY_CHECKPOINT_BASENAME_RE.test(base);
}

/** Strips OS/editor transient noise paths from a `FolderDiffSummary`. */
export function filterMeaningfulFolderDiff(diff: FolderDiffSummary): FolderDiffSummary {
  return {
    added: diff.added.filter((p) => !isNoisyAutoCheckpointPath(p)),
    modified: diff.modified.filter((p) => !isNoisyAutoCheckpointPath(p)),
    deleted: diff.deleted.filter((p) => !isNoisyAutoCheckpointPath(p)),
    skippedGit: diff.skippedGit,
  };
}

export function countFolderDiffEntries(diff: FolderDiffSummary): number {
  return diff.added.length + diff.modified.length + diff.deleted.length;
}

export interface WorkspaceFileShortEntry {
  grantId: string;
  mountName: string;
  relativePath: string;
  fileName: string;
  ext: string;
  readOnly: boolean;
  isWorkbook: boolean;
  sizeBytes: number;
  modifiedAt: number;
}

const SKIP_WORKSPACE_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  '__pycache__',
  '.venv',
  'dist',
  '.next',
]);

/**
 * Stage 7 (#367): Lists concise, host-path-free file choices across enabled authorized shared
 * folders (up to depth 2, bounded at 120 files, `.xlsx` workbooks sorted first) so the unified
 * Process Tree inline collaboration UI never asks users to hand-type paths.
 */
export function listWorkspaceFilesInGrants(
  grants: readonly SharedFolderGrant[],
  opts?: { maxDepth?: number; maxFiles?: number },
): WorkspaceFileShortEntry[] {
  const maxDepth = Math.max(0, Math.min(4, opts?.maxDepth ?? 2));
  const maxFiles = Math.max(1, Math.min(300, opts?.maxFiles ?? 120));
  const out: WorkspaceFileShortEntry[] = [];

  for (const grant of grants) {
    if (!grant.enabled) continue;
    const walk = (dirPath: string, relPrefix: string, depth: number) => {
      if (out.length >= maxFiles) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (out.length >= maxFiles) break;
        if (entry.name.startsWith('.') || SKIP_WORKSPACE_DIR_NAMES.has(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          if (depth < maxDepth) {
            walk(full, rel, depth + 1);
          }
          continue;
        }
        if (!entry.isFile() || isNoisyAutoCheckpointPath(rel)) continue;
        let st: fs.Stats;
        try {
          st = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        out.push({
          grantId: grant.id,
          mountName: grant.mountName,
          relativePath: rel,
          fileName: entry.name,
          ext,
          readOnly: grant.mode === 'ro',
          isWorkbook: ext === '.xlsx',
          sizeBytes: st.size,
          modifiedAt: Math.round(st.mtimeMs),
        });
      }
    };
    walk(grant.hostPath, '', 0);
  }

  out.sort((a, b) => {
    if (a.isWorkbook !== b.isWorkbook) return a.isWorkbook ? -1 : 1;
    if (a.modifiedAt !== b.modifiedAt) return b.modifiedAt - a.modifiedAt;
    return a.relativePath.localeCompare(b.relativePath);
  });
  return out;
}

export interface ContentDirtyFolderChange {
  mountName: string;
  diff: FolderDiffSummary;
}

/**
 * Formats a concise, host-path-free timeline checkpoint label describing actual file mutations
 * (e.g. `文件变化：summary.md (+1)`, `文件变化：report.py 等 3 处 (+1 ~2)`).
 */
export function formatFileChangeCheckpointLabel(
  changes: readonly ContentDirtyFolderChange[],
  prefix = '文件变化',
): string {
  let added = 0;
  let modified = 0;
  let deleted = 0;
  let firstFile: string | null = null;
  let firstKind: 'added' | 'modified' | 'deleted' | null = null;

  for (const ch of changes) {
    const clean = filterMeaningfulFolderDiff(ch.diff);
    added += clean.added.length;
    modified += clean.modified.length;
    deleted += clean.deleted.length;
    if (!firstFile) {
      if (clean.added.length > 0) {
        firstFile = path.posix.basename(clean.added[0]!.replaceAll('\\', '/'));
        firstKind = 'added';
      } else if (clean.modified.length > 0) {
        firstFile = path.posix.basename(clean.modified[0]!.replaceAll('\\', '/'));
        firstKind = 'modified';
      } else if (clean.deleted.length > 0) {
        firstFile = path.posix.basename(clean.deleted[0]!.replaceAll('\\', '/'));
        firstKind = 'deleted';
      }
    }
  }

  const total = added + modified + deleted;
  if (total === 0 || !firstFile) {
    return prefix;
  }

  const safeName = firstFile.length > 36 ? `${firstFile.slice(0, 35)}…` : firstFile;
  const badges: string[] = [];
  if (added > 0) badges.push(`+${added}`);
  if (modified > 0) badges.push(`~${modified}`);
  if (deleted > 0) badges.push(`-${deleted}`);
  const badgeStr = badges.join(' ');

  if (total === 1) {
    const verb = firstKind === 'deleted' ? `删除 ${safeName}` : safeName;
    return `${prefix}：${verb} (${badgeStr})`;
  }
  return `${prefix}：${safeName} 等 ${total} 处 (${badgeStr})`;
}

export interface DecoupledHumanTakeoverDeps {
  isBusy: () => boolean;
  setBusy: (busy: boolean) => void;
  canTakeover: () => boolean;
  beginSyncState: () => void;
  clearSpatialTool: () => Promise<void>;
  enableHumanControl: () => Promise<void>;
  triggerAsyncBaselines: () => Promise<void>;
  onAsyncBaselineError?: (err: unknown) => void;
}

/**
 * Stage 5A (#299): Executes human takeover control-plane handoff (`clearSpatialTool` + `enableHumanControl`),
 * immediately releases `busy`, and fires `triggerAsyncBaselines()` asynchronously WITHOUT awaiting it so
 * slow APFS baseline snapshots on large shared folders NEVER block human takeover responsiveness.
 */
export async function runDecoupledHumanTakeover(
  deps: DecoupledHumanTakeoverDeps,
): Promise<boolean> {
  if (deps.isBusy() || !deps.canTakeover()) {
    return false;
  }
  deps.setBusy(true);
  let completed = false;
  try {
    deps.beginSyncState();
    await deps.clearSpatialTool();
    await deps.enableHumanControl();
    completed = true;
  } finally {
    deps.setBusy(false);
  }
  if (completed) {
    void deps.triggerAsyncBaselines().catch((err) => {
      deps.onAsyncBaselineError?.(err);
    });
  }
  return completed;
}

export type ContentDirtyScanStatus = 'clean' | 'dirty' | 'unknown';

export interface ContentDirtyUnknownGrant {
  grantId: string;
  mountName: string;
  reason: 'snapshot_missing' | 'scan_error';
  errorMessage?: string;
}

export interface InspectDirtySharedFoldersResult {
  status: ContentDirtyScanStatus;
  dirty: boolean;
  totalChanged: number;
  changes: ContentDirtyFolderChange[];
  unknownGrants: ContentDirtyUnknownGrant[];
}

export interface InspectDirtySharedFoldersDeps {
  grants: readonly SharedFolderGrant[];
  lastCheckpointSnapshotByGrant: ReadonlyMap<string, string>;
  listSnapshots: (grantId: string) => readonly FolderSnapshotMeta[];
  getCachedDiff?: (grantId: string) => FolderDiffSummary | null;
  canUseCachedDiff?: (grant: SharedFolderGrant, baselineSnapId: string) => boolean;
  previewDiffAsync: (hostPath: string, snapshotPath: string) => Promise<FolderDiffSummary>;
}

/**
 * Stage 5A/5B (#299/#310 Codex P1-3): Non-blocking tri-state (`clean | dirty | unknown`) content-dirty
 * inspection across enabled RW shared folders. Missing baseline snapshots or diff errors are explicitly
 * recorded in `unknownGrants` with `status: 'unknown'` — NEVER silently reported as `'clean'`.
 */
export async function inspectDirtySharedFoldersAsync(
  deps: InspectDirtySharedFoldersDeps,
): Promise<InspectDirtySharedFoldersResult> {
  const rwGrants = deps.grants.filter((g) => g.enabled && g.mode === 'rw');
  const changes: ContentDirtyFolderChange[] = [];
  const unknownGrants: ContentDirtyUnknownGrant[] = [];
  let totalChanged = 0;

  for (const grant of rwGrants) {
    const baselineSnapId =
      deps.lastCheckpointSnapshotByGrant.get(grant.id) ?? grant.lastSnapshotId ?? null;
    if (!baselineSnapId) {
      // Brand-new RW folder without any snapshot yet: mark dirty so a baseline snapshot gets recorded
      changes.push({
        mountName: grant.mountName,
        diff: { added: [grant.mountName], modified: [], deleted: [], skippedGit: true },
      });
      totalChanged += 1;
      continue;
    }
    try {
      const snapMeta = deps
        .listSnapshots(grant.id)
        .find((s) => s.snapshotId === baselineSnapId);
      if (!snapMeta) {
        unknownGrants.push({
          grantId: grant.id,
          mountName: grant.mountName,
          reason: 'snapshot_missing',
        });
        continue;
      }

      let rawDiff: FolderDiffSummary | null = null;
      if (
        baselineSnapId === grant.lastSnapshotId &&
        deps.getCachedDiff &&
        (!deps.canUseCachedDiff || deps.canUseCachedDiff(grant, baselineSnapId))
      ) {
        rawDiff = deps.getCachedDiff(grant.id);
      }
      if (!rawDiff) {
        rawDiff = await deps.previewDiffAsync(grant.hostPath, snapMeta.snapshotPath);
      }

      const filtered = filterMeaningfulFolderDiff(rawDiff);
      const count = countFolderDiffEntries(filtered);
      if (count > 0) {
        changes.push({ mountName: grant.mountName, diff: filtered });
        totalChanged += count;
      }
    } catch (err) {
      unknownGrants.push({
        grantId: grant.id,
        mountName: grant.mountName,
        reason: 'scan_error',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const dirty = changes.length > 0;
  const status: ContentDirtyScanStatus =
    unknownGrants.length > 0 ? 'unknown' : dirty ? 'dirty' : 'clean';
  return { status, dirty, totalChanged, changes, unknownGrants };
}

export const MAX_HOST_TREE_THUMBNAIL_B64 = 98_304;

export interface HostTreeThumbnailCaptureDeps {
  treeThumbnailsEnabled: () => boolean;
  isShuttingDown: () => boolean;
  isVmRunning: () => boolean;
  isGuestScreenReady: () => boolean;
  getSeatInstanceId: () => string;
  getWorkspaceRevision?: () => number | undefined;
  /** Codex P1-6: live floor controlOwner; refuses capture if not `'Agent'` or if control changes mid-flight. */
  getControlOwner?: () => string;
  /** Codex M0-1: floor epoch counter; rejects stale frames if a fast Takeover->Handoff cycle occurred mid-flight. */
  getFloorEpoch?: () => number;
  /** Codex M0-1: monotonic toggle/restart generation; rejects stale frames across toggle/restart transitions. */
  getThumbnailGeneration?: () => number;
  getActiveApp: () => string | null;
  observeGuestScreenshot: () => Promise<Record<string, unknown>>;
  shouldRedact: (obs: Record<string, unknown>, activeApp: string | null) => boolean;
  now?: () => number;
}

/**
 * Stage 5B-UX2 (#321) + Stage 6B Codex P1-6 (#332) + M0-1 (#342):
 * Captures a host-local 320px JPEG thumbnail at checkpoint creation time ONLY (never retrofits
 * current desktop onto historical nodes), strictly decoupled from passive trajectory recording
 * and OFF by default until explicitly enabled by the user.
 * - Refuses capture when `controlOwner !== 'Agent'` before or after RPC.
 * - Verifies `seatInstanceId`, `workspaceRevision`, `floorEpoch`, `thumbnailGeneration`, and
 *   `treeThumbnailsEnabled` stayed intact mid-flight (blocks stale frames across fast Takeover->Handoff).
 * - Fails closed on sensitive apps, password fields, or unknown/null `focusedElement` (`privacyRedacted: true`).
 * - Enforces `MAX_HOST_TREE_THUMBNAIL_B64 = 98_304` (~72 KiB JPEG); records `thumbnailCapturedAt`.
 */
export async function captureHostTreeThumbnailWithDeps(
  deps: HostTreeThumbnailCaptureDeps,
): Promise<{ thumbnailBase64?: string; privacyRedacted?: boolean; thumbnailCapturedAt?: number }> {
  if (
    !deps.treeThumbnailsEnabled() ||
    deps.isShuttingDown() ||
    !deps.isVmRunning() ||
    !deps.isGuestScreenReady()
  ) {
    return {};
  }
  if (deps.getControlOwner && deps.getControlOwner() !== 'Agent') {
    return { privacyRedacted: true };
  }
  const seatInstanceBefore = deps.getSeatInstanceId();
  const revBefore = deps.getWorkspaceRevision ? (deps.getWorkspaceRevision() ?? null) : null;
  const floorEpochBefore = deps.getFloorEpoch ? deps.getFloorEpoch() : null;
  const thumbGenBefore = deps.getThumbnailGeneration ? deps.getThumbnailGeneration() : null;
  try {
    const obs = await deps.observeGuestScreenshot();
    if (!deps.treeThumbnailsEnabled() || deps.isShuttingDown()) {
      return {};
    }
    if (deps.getControlOwner && deps.getControlOwner() !== 'Agent') {
      return { privacyRedacted: true };
    }
    if (deps.getSeatInstanceId() !== seatInstanceBefore) {
      return {};
    }
    if (revBefore !== null && deps.getWorkspaceRevision && (deps.getWorkspaceRevision() ?? null) !== revBefore) {
      return {};
    }
    if (floorEpochBefore !== null && deps.getFloorEpoch && deps.getFloorEpoch() !== floorEpochBefore) {
      return {};
    }
    if (
      thumbGenBefore !== null &&
      deps.getThumbnailGeneration &&
      deps.getThumbnailGeneration() !== thumbGenBefore
    ) {
      return {};
    }
    if (deps.shouldRedact(obs, deps.getActiveApp())) {
      return { privacyRedacted: true };
    }
    if (obs && typeof obs === 'object' && obs.screenshot && typeof obs.screenshot === 'object') {
      const shot = obs.screenshot as Record<string, unknown>;
      const rawB64 = typeof shot.base64 === 'string' ? shot.base64 : undefined;
      if (rawB64 && rawB64.length > 0 && rawB64.length <= MAX_HOST_TREE_THUMBNAIL_B64) {
        return {
          thumbnailBase64: rawB64,
          thumbnailCapturedAt: (deps.now ?? Date.now)(),
        };
      }
    }
  } catch {
    // Best-effort host-local visual card thumbnail; never disrupt checkpoint ops
  }
  return {};
}

export interface ProcessTreeBranchTransitionParams {
  mode: 'fork_and_switch' | 'switch_branch';
  nodeId?: string;
  branchId?: string;
  label?: string;
  instruction?: string;
  processTree: ProcessTreeStore;
  workspaceCoordinator: WorkspaceCoordinator;
  timeMachine: ApfsFolderTimeMachine;
  resolveGrant: (grantId: string) => SharedFolderGrant | null | undefined;
  /** Optional list of all active enabled RW grant IDs to verify pre-switch auto-save covered every folder (Codex P0-1). */
  getActiveRwGrantIds?: () => string[];
  inspectDirty: () => Promise<InspectDirtySharedFoldersResult>;
  capturePreSwitchCheckpoint: (label: string, changedFileCount: number) => Promise<VmTimelineCheckpoint>;
  assertWritersQuiescent?: () => Promise<void>;
  onRecoveryRequired?: (reason: string) => void;
  onTargetRestored?: (grantId: string, snapshotId: string, timestamp: number) => void;
  onCommitRewind?: (info: {
    targetCheckpointId: string;
    targetSeq: number;
    targetLabel: string;
    restoredMountNames: string[];
    instruction?: string;
  }) => VmRewindDirective;
}

export interface ProcessTreeBranchTransitionResult {
  mode: 'fork_and_switch' | 'switch_branch';
  branch: ProcessTreeBranch;
  activeNode: ProcessTreeNode;
  previousBranchLabel: string;
  autoSavedPreviousBranch: boolean;
  restoredMountNames: string[];
  skippedMountNames: string[];
  positions: ProcessTreeThreePositions;
  directive?: VmRewindDirective;
}

/**
 * Stage 5B-UX (#315) + Stage 6B Codex P0-1 & P1-1 (#332):
 * Strictly atomic transactional "fork & switch" (`fork_and_switch`) and "switch branch"
 * (`switch_branch`) state machine:
 * 1. Validates target node is `'sealed'` with snapshots; for `switch_branch`, enforces P1-1
 *    `processTree.isBranchTip(branchId, nodeId)` so non-tip history nodes MUST fork instead of
 *    rewriting branch head ancestry.
 * 2. Runs tri-state `inspectDirty()`: fail-closes on `'unknown'`; when `'dirty'`, auto-seals a
 *    `'pre_rewind'` checkpoint AND verifies it is `'sealed'` covering all dirty/active RW folders
 *    (refuses partial saves fail-closed — never pretends `autoSavedPreviousBranch = true`!).
 * 3. Runs `WorkspaceCoordinator.executeRestore` with strict `ineligiblePolicy: 'fail_all'`
 *    (aborts before mutating any folder if ANY target folder is read-only/disabled/revoked).
 * 4. If `executeRestore` commits on disk and ANY subsequent ProcessTree/rewind step throws,
 *    immediately persists `0o600` `recovery_required` via `workspaceCoordinator.markExternalRecoveryRequired`
 *    so disk & tree can never silently diverge across restarts.
 */
export async function executeProcessTreeBranchTransition(
  params: ProcessTreeBranchTransitionParams,
): Promise<ProcessTreeBranchTransitionResult> {
  const { processTree, workspaceCoordinator, timeMachine, resolveGrant } = params;
  if (workspaceCoordinator.isRecoveryRequired()) {
    throw new Error('工作区处于待恢复核对锁定状态，请先核对工作区并解除写锁后再切换分支');
  }

  // 1. Validate target branch & sealed node BEFORE touching disk or mutating tree state
  let targetBranch: ProcessTreeBranch | null = null;
  let targetNode: ProcessTreeNode | null = null;

  if (params.mode === 'fork_and_switch') {
    const nid = typeof params.nodeId === 'string' ? params.nodeId.trim() : '';
    if (!nid) {
      throw new Error('缺少要分叉的节点 ID');
    }
    targetNode = processTree.getNode(nid);
    if (!targetNode) {
      throw new Error(`未找到目标节点 (${nid})`);
    }
    if (targetNode.kind !== 'sealed' || targetNode.sharedFolderSnapshots.length === 0) {
      const hint = targetNode.fileBaseNodeId
        ? `请改选最近的已封存节点（${targetNode.fileBaseNodeId}）再开新分支`
        : '该节点未包含完整的共享目录快照，无法直接开新分支';
      throw new Error(`节点「${targetNode.label}」为${targetNode.kind === 'marker' ? '轻量书签' : '部分节点'}，不可直接分叉；${hint}`);
    }
  } else {
    const bid = typeof params.branchId === 'string' ? params.branchId.trim() : '';
    if (!bid) {
      throw new Error('缺少要切换的分支 ID');
    }
    targetBranch = processTree.getBranch(bid);
    if (!targetBranch) {
      throw new Error(`未找到目标分支 (${bid})`);
    }
    if (targetBranch.status === 'archived') {
      throw new Error(`分支「${targetBranch.label}」已归档，无法切换`);
    }
    const requestedNodeId =
      typeof params.nodeId === 'string' && params.nodeId.trim()
        ? params.nodeId.trim()
        : targetBranch.headNodeId;
    if (!requestedNodeId) {
      throw new Error(`分支「${targetBranch.label}」尚无已封存节点，无法切换`);
    }
    targetNode = processTree.getNode(requestedNodeId);
    if (!targetNode || targetNode.branchId !== targetBranch.branchId) {
      throw new Error(`节点 (${requestedNodeId}) 不属于目标分支「${targetBranch.label}」`);
    }
    // Codex P1-1: Refuse in-place branch switch to any non-tip historical node!
    if (!processTree.isBranchTip(targetBranch.branchId, targetNode.nodeId)) {
      throw new Error(
        `节点「${targetNode.label}」不是分支「${targetBranch.label}」的当前末端，为保留原末端历史请改用「从这里开新分支继续做」(fork_and_switch)`,
      );
    }
    if (targetNode.kind !== 'sealed' || targetNode.sharedFolderSnapshots.length === 0) {
      const hint = targetNode.fileBaseNodeId
        ? `请改选最近的已封存节点（${targetNode.fileBaseNodeId}）再切换`
        : '该节点不包含完整的共享目录快照，无法直接切换';
      throw new Error(`节点「${targetNode.label}」为${targetNode.kind === 'marker' ? '轻量书签' : '部分节点'}，不可直接切换；${hint}`);
    }
  }

  // Pre-verify every referenced snapshot still exists on disk AND every referenced grant is currently writable before auto-saving!
  const ineligibleReasons: string[] = [];
  for (const snapRef of targetNode.sharedFolderSnapshots) {
    const grant = resolveGrant(snapRef.grantId);
    if (!grant) {
      ineligibleReasons.push(`${snapRef.mountName}(已撤销授权)`);
      continue;
    }
    if (!grant.enabled) {
      ineligibleReasons.push(`${snapRef.mountName}(已禁用)`);
      continue;
    }
    if (grant.mode !== 'rw') {
      ineligibleReasons.push(`${snapRef.mountName}(已改为只读)`);
      continue;
    }
    const found = timeMachine
      .listSnapshots(snapRef.grantId)
      .find((s) => s.snapshotId === snapRef.snapshotId);
    if (!found) {
      ineligibleReasons.push(`${snapRef.mountName}(缺少快照 ${snapRef.snapshotId})`);
    }
  }
  if (ineligibleReasons.length > 0) {
    throw new Error(
      `多目录一致性校验失败，以下目录不可恢复（已中止切支且未改动任何文件，可改用只读差异对比）：${ineligibleReasons.join('、')}`,
    );
  }

  const posBefore = processTree.getPositions();
  const prevBranch = processTree.getBranch(posBefore.liveBranchId);
  const previousBranchLabel = prevBranch?.label ?? '原分支';

  // 2. Tri-state dirty inspection on current live branch: fail-closed on 'unknown', strict verified seal on 'dirty' (Codex P0-1)
  const dirtyScan = await params.inspectDirty();
  if (dirtyScan.status === 'unknown') {
    const unknownNames = dirtyScan.unknownGrants.map((u) => u.mountName).join('、') || '共享目录';
    throw new Error(
      `无法切换分支：共享目录（${unknownNames}）差异状态未知（快照缺失或扫描异常），已拒绝切支以防丢失改动`,
    );
  }

  let autoSavedPreviousBranch = false;
  if (dirtyScan.status === 'dirty' && dirtyScan.dirty) {
    const saveLabel = formatFileChangeCheckpointLabel(dirtyScan.changes, '切支前自动保存');
    const savedCp = await params.capturePreSwitchCheckpoint(saveLabel, dirtyScan.totalChanged);
    const savedGrantIds = new Set(savedCp.sharedFolderSnapshots.map((s) => s.grantId));
    const savedMountNames = new Set(savedCp.sharedFolderSnapshots.map((s) => s.mountName));
    const missingGrantIds = (params.getActiveRwGrantIds ? params.getActiveRwGrantIds() : []).filter(
      (gid) => !savedGrantIds.has(gid),
    );
    const missingDirtyMounts = dirtyScan.changes
      .map((c) => c.mountName)
      .filter((mountName) => !savedMountNames.has(mountName));
    const savedNode = processTree
      .listNodes({ includeThumbnails: false })
      .find((n) => n.branchId === posBefore.liveBranchId && n.checkpointId === savedCp.checkpointId);
    if (
      savedCp.sharedFolderSnapshots.length === 0 ||
      missingGrantIds.length > 0 ||
      missingDirtyMounts.length > 0 ||
      (savedNode && savedNode.kind !== 'sealed')
    ) {
      throw new Error(
        `切支前自动保存原分支不完整（部分目录未能封存快照），已中止切支以防丢失原分支改动`,
      );
    }
    autoSavedPreviousBranch = true;
  }

  // 3. Execute unified transactional disk restore with strict `fail_all` policy BEFORE mutating tree branch activation
  const res = await workspaceCoordinator.executeRestore({
    kind: 'timeline_rewind',
    checkpointId: targetNode.checkpointId ?? targetNode.nodeId,
    targets: targetNode.sharedFolderSnapshots.map((s) => ({
      grantId: s.grantId,
      snapshotId: s.snapshotId,
      mountName: s.mountName,
    })),
    ineligiblePolicy: 'fail_all',
    ...(params.assertWritersQuiescent
      ? { assertWritersQuiescent: params.assertWritersQuiescent }
      : {}),
  });

  if (res.recoveryRequired || res.status === 'recovery_required') {
    const reason =
      res.journal.recoveryReason ??
      res.errorMessage ??
      '切支恢复补偿失败，已锁定 Agent 写入并保留原分支状态，请人工核对工作区后再解除锁定';
    params.onRecoveryRequired?.(reason);
    throw new Error(reason);
  }

  if (res.status === 'skipped_only' || (!res.ok && res.skippedTargets.length > 0)) {
    const skippedDesc = res.skippedTargets
      .map((s) => `${s.mountName}(${s.reason})`)
      .join('、');
    throw new Error(
      res.errorMessage ||
        `多目录一致性校验失败，以下目录不可恢复（已中止切支且未改动任何文件，可改用只读差异对比）：${skippedDesc}`,
    );
  }

  if (!res.ok || res.status !== 'committed') {
    const compSuffix =
      res.compensatedGrantIds.length > 0
        ? `（已自动逆序回滚 ${res.compensatedGrantIds.length} 个已改动目录，原分支未受影响）`
        : '';
    throw new Error(`${res.errorMessage || '切支文件恢复失败'}${compSuffix}`);
  }

  // 4. ONLY AFTER transactional restore committed -> activate target/forked branch in ProcessTreeStore!
  // Codex P0-1: if ANY post-commit tree/rewind step throws, immediately persist `0o600` `recovery_required` lock!
  let activeBranch: ProcessTreeBranch;
  let activeNode: ProcessTreeNode;
  let positions: ProcessTreeThreePositions;
  let restoredMountNames: string[] = [];
  let skippedMountNames: string[] = [];
  let directive: VmRewindDirective | undefined;

  try {
    if (params.mode === 'fork_and_switch') {
      const forked = await processTree.forkBranchFromNode({
        nodeId: targetNode.nodeId,
        ...(params.label ? { label: params.label } : {}),
        timeMachine,
        resolveGrant,
        materializeDraft: false,
      });
      positions = processTree.activateBranch(forked.branch.branchId, forked.rootNode.nodeId);
      activeBranch = processTree.getBranch(forked.branch.branchId) ?? forked.branch;
      activeNode = forked.rootNode;
    } else {
      positions = processTree.activateBranch(targetBranch!.branchId, targetNode.nodeId);
      activeBranch = processTree.getBranch(targetBranch!.branchId) ?? targetBranch!;
      activeNode = targetNode;
    }

    restoredMountNames = [];
    for (const restored of res.restoredTargets) {
      params.onTargetRestored?.(restored.grantId, restored.snapshotId, activeNode.timestamp);
      restoredMountNames.push(restored.mountName);
    }
    skippedMountNames = res.skippedTargets.map((s) => s.mountName);

    directive = params.onCommitRewind?.({
      targetCheckpointId: activeNode.checkpointId ?? activeNode.nodeId,
      targetSeq: activeNode.seq,
      targetLabel: `${activeBranch.label} · ${activeNode.label}`,
      restoredMountNames,
      ...(params.instruction && params.instruction.trim()
        ? { instruction: params.instruction.trim() }
        : {}),
    });
  } catch (postCommitErr) {
    const errMsg = postCommitErr instanceof Error ? postCommitErr.message : String(postCommitErr);
    const reason = `磁盘快照已提交恢复，但过程树或倒带提交失败（${errMsg}）；已持久化锁定写入，请人工核对工作区后再解除恢复锁`;
    await workspaceCoordinator.markExternalRecoveryRequired(reason, {
      checkpointId: targetNode.checkpointId ?? targetNode.nodeId,
    });
    params.onRecoveryRequired?.(reason);
    throw new Error(reason);
  }

  return {
    mode: params.mode,
    branch: activeBranch,
    activeNode,
    previousBranchLabel,
    autoSavedPreviousBranch,
    restoredMountNames,
    skippedMountNames,
    positions,
    ...(directive ? { directive } : {}),
  };
}
