/**
 * Isolated macOS VM (`Virtualization.framework`), hot-controlled shared folder grants,
 * APFS `clonefile` Time Machine snapshots, and zero-config host auto-planning contracts.
 *
 * Security boundary: VM installation, lifecycle control, and host folder authorization
 * are strictly trusted human-only surfaces (NEVER exposed via MCP / `BatonPassIpcServer`).
 */

export type FolderAccessMode = 'ro' | 'rw';

export type VmLifecycleState =
  | 'not_installed'
  | 'downloading'
  | 'installing'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'paused'
  | 'suspending'
  | 'suspended'
  | 'error';

export type VmWindowMode = 'full' | 'mini' | 'hidden';

/** Host macOS microphone TCC authorization status reported by `batonpass-vmhost` (Stage 6B). */
export type VmMicPermissionStatus =
  | 'authorized'
  | 'denied'
  | 'restricted'
  | 'not_determined'
  | 'unsupported';

export interface SharedFolderGrant {
  id: string;
  hostPath: string;
  mountName: string;
  mode: FolderAccessMode;
  enabled: boolean;
  addedAt: number;
  lastSnapshotId?: string | null;
  lastSnapshotAt?: number | null;
}

/** Wire descriptor sent to `batonpass-vmhost` `vm.set_folders` over authenticated UDS. */
export interface ActiveVmFolderShare {
  mountName: string;
  hostPath: string;
  readOnly: boolean;
}

export interface FolderSnapshotMeta {
  snapshotId: string;
  grantId: string;
  hostPath: string;
  snapshotPath: string;
  createdAt: number;
  label?: string;
  fileCount: number;
  totalBytes: number;
  method: 'apfs_clonefile' | 'copy_fallback';
}

export interface FolderDiffSummary {
  added: string[];
  modified: string[];
  deleted: string[];
  skippedGit: boolean;
}

export interface VmDiskSnapshotMeta {
  snapshotId: string;
  label: string;
  createdAt: number;
  diskBytes: number;
  method: 'apfs_clonefile' | 'copy_fallback';
  macosVersion?: string;
  hasAuxiliaryStorage: boolean;
  isGolden: boolean;
}

export interface FolderChangeWatchItem {
  grantId: string;
  mountName: string;
  hostPath: string;
  changedCount: number;
  added: number;
  modified: number;
  deleted: number;
  skippedGit: boolean;
  updatedAt: number;
}

export interface FolderHandoffFileEntry {
  relPath: string;
  guestPath: string;
  kind: 'added' | 'modified' | 'deleted';
  binary: boolean;
  redacted: boolean;
  sizeBytes?: number;
  lineStats?: { added: number; removed: number };
  excerpt?: string;
}

export interface FolderHandoffBrief {
  generatedAt: number;
  folders: Array<{
    grantId: string;
    mountName: string;
    guestRoot: string;
    addedCount: number;
    modifiedCount: number;
    deletedCount: number;
    skippedGit: boolean;
    entries: FolderHandoffFileEntry[];
  }>;
  totalChangedCount: number;
  promptText: string;
}

export interface HostVolumeInfo {
  name: string;
  path: string;
  freeBytes: number;
  isExternal: boolean;
  isApfs: boolean;
}

export interface VmHostProfile {
  arch: string;
  osVersion: string;
  cpuCores: number;
  memoryBytes: number;
  freeDiskBytes: number;
  virtualizationSupported: boolean;
  swiftAvailable: boolean;
  volumes: HostVolumeInfo[];
}

export interface VmRestoreImageInfo {
  url: string;
  buildVersion: string;
  operatingSystemVersion: string;
  minimumSupportedCPUCount: number;
  minimumSupportedMemorySize: number;
}

export interface VmAutoPlan {
  cpuCount: number;
  memoryBytes: number;
  diskSizeBytes: number;
  storageDir: string;
  warnings: string[];
  recommended: boolean;
}

export interface VmProgressInfo {
  phase: 'downloading' | 'installing';
  fraction: number;
  bytesDone?: number;
  bytesTotal?: number;
  message: string;
}

export interface VmStatusSnapshot {
  state: VmLifecycleState;
  vmId: string;
  name: string;
  storageDir: string;
  vmDir: string;
  diskUsedBytes: number;
  diskProvisionedBytes: number;
  hasSavedState: boolean;
  cpuCount: number;
  memoryBytes: number;
  macosVersion?: string;
  windowMode: VmWindowMode;
  audioOutputEnabled?: boolean;
  microphoneEnabled?: boolean;
  micPermission?: VmMicPermissionStatus;
  progress?: VmProgressInfo | null;
  folders: SharedFolderGrant[];
  errorMessage?: string | null;
}
