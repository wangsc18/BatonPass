import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VmDiskSnapshotMeta, VmLifecycleState } from '@batonpass/protocol';

export const DEFAULT_MAX_VM_DISK_SNAPSHOTS = 5;

const SAFE_SNAPSHOT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/;
const VM_BUNDLE_FILES = ['disk.img', 'AuxiliaryStorage.img', 'vm-config.json'] as const;
const MAX_JSON_FILE_BYTES = 64 * 1024;
const COPY_CHUNK_BYTES = 256 * 1024;

function defaultCloneBinaryPath(): string {
  // Read-only lookup of sibling binary `packages/macos-vm/bin/batonpass-clone` (never writes to it)
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'macos-vm', 'bin', 'batonpass-clone');
}

function execFilePromise(
  bin: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${path.basename(bin)} failed: ${stderr.trim() || err.message}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function assertSafeSnapshotId(snapshotId: string): void {
  if (!SAFE_SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new Error(`Invalid VM snapshotId: "${snapshotId}"`);
  }
}

function assertOwnedNonSymlinkDir(dirPath: string, label: string): fs.Stats {
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory ${label}: ${dirPath}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${label} is not owned by current user: ${dirPath}`);
  }
  return st;
}

function assertOwnedRegularFile(filePath: string, label: string): fs.Stats {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing symlink or non-regular ${label}: ${filePath}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${label} is not owned by current user: ${filePath}`);
  }
  return st;
}

function ensurePrivateSnapshotsDir(vmDir: string): string {
  assertOwnedNonSymlinkDir(vmDir, 'VM directory');
  const snapshotsDir = path.join(vmDir, 'snapshots');
  try {
    const st = fs.lstatSync(snapshotsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory snapshots root: ${snapshotsDir}`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`Snapshots root is not owned by current user: ${snapshotsDir}`);
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error(
        `Snapshots root has overly broad permissions (0${(st.mode & 0o777).toString(8)}): ${snapshotsDir}`,
      );
    }
    return snapshotsDir;
  } catch (err) {
    if (!err || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  fs.mkdirSync(snapshotsDir, { mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(snapshotsDir, 0o700);
  }
  assertOwnedNonSymlinkDir(snapshotsDir, 'snapshots root');
  return snapshotsDir;
}

function readSmallOwnedJson(filePath: string, label: string): Record<string, unknown> | null {
  let fd: number | null = null;
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) return null;

    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_JSON_FILE_BYTES) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;

    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function writePrivateMetaJson(metaPath: string, meta: VmDiskSnapshotMeta): void {
  const parent = path.dirname(metaPath);
  const tmpPath = path.join(
    parent,
    `.meta.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    try {
      const existing = fs.lstatSync(metaPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`Refusing to overwrite symlink or non-regular meta.json: ${metaPath}`);
      }
      if (typeof process.getuid === 'function' && existing.uid !== process.getuid()) {
        throw new Error(`Refusing to overwrite foreign-owned meta.json: ${metaPath}`);
      }
    } catch (err) {
      if (!err || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    fs.renameSync(tmpPath, metaPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function parseSnapshotMeta(raw: Record<string, unknown> | null): VmDiskSnapshotMeta | null {
  if (!raw) return null;
  if (
    typeof raw.snapshotId !== 'string' ||
    !SAFE_SNAPSHOT_ID_RE.test(raw.snapshotId) ||
    typeof raw.label !== 'string' ||
    typeof raw.createdAt !== 'number' ||
    !Number.isFinite(raw.createdAt) ||
    typeof raw.diskBytes !== 'number' ||
    !Number.isFinite(raw.diskBytes) ||
    (raw.method !== 'apfs_clonefile' && raw.method !== 'copy_fallback') ||
    typeof raw.hasAuxiliaryStorage !== 'boolean' ||
    typeof raw.isGolden !== 'boolean'
  ) {
    return null;
  }
  return {
    snapshotId: raw.snapshotId,
    label: raw.label,
    createdAt: raw.createdAt,
    diskBytes: raw.diskBytes,
    method: raw.method,
    ...(typeof raw.macosVersion === 'string' && raw.macosVersion ? { macosVersion: raw.macosVersion } : {}),
    hasAuxiliaryStorage: raw.hasAuxiliaryStorage,
    isGolden: raw.isGolden,
  };
}

/**
 * Safe non-symlink-following regular file copy fallback using `O_NOFOLLOW` + `O_EXCL` (`0o600`).
 */
function copyRegularFileSafe(srcPath: string, dstPath: string): void {
  let srcFd: number | null = null;
  let dstFd: number | null = null;
  try {
    srcFd = fs.openSync(srcPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const srcSt = fs.fstatSync(srcFd);
    if (!srcSt.isFile()) {
      throw new Error(`Source is not a regular file: ${srcPath}`);
    }
    if (typeof process.getuid === 'function' && srcSt.uid !== process.getuid()) {
      throw new Error(`Source file is not owned by current user: ${srcPath}`);
    }

    dstFd = fs.openSync(
      dstPath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );

    const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(srcFd, buf, 0, buf.length, null)) > 0) {
      let written = 0;
      while (written < bytesRead) {
        const n = fs.writeSync(dstFd, buf, written, bytesRead - written);
        if (n <= 0) {
          throw new Error(`Short write while copying ${srcPath} -> ${dstPath}`);
        }
        written += n;
      }
    }
    if (process.platform !== 'win32') {
      fs.fchmodSync(dstFd, 0o600);
    }
    fs.fsyncSync(dstFd);
  } catch (err) {
    if (dstFd !== null) {
      try {
        fs.closeSync(dstFd);
      } catch {
        // ignore
      }
      dstFd = null;
    }
    try {
      fs.unlinkSync(dstPath);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    if (srcFd !== null) {
      try {
        fs.closeSync(srcFd);
      } catch {
        // ignore
      }
    }
    if (dstFd !== null) {
      try {
        fs.closeSync(dstFd);
      } catch {
        // ignore
      }
    }
  }
}

function measureSparseDiskBytes(st: fs.Stats): number {
  if (typeof st.blocks === 'number' && st.blocks > 0) {
    return st.blocks * 512;
  }
  return Math.max(0, st.size);
}

function formatBlockedStateError(vmState: VmLifecycleState, action: 'create' | 'restore'): string {
  const op = action === 'create' ? '创建整机母盘快照' : '还原整机母盘快照';
  if (vmState === 'running' || vmState === 'starting') {
    return `虚拟机正在运行中，磁盘处于活态不能直接${op}，请先彻底关机`;
  }
  if (vmState === 'paused') {
    return `虚拟机处于冻结（paused）状态，磁盘仍处于活态，请先彻底关机后再${op}`;
  }
  if (vmState === 'suspended' || vmState === 'suspending') {
    return `虚拟机处于挂起状态（存在内存镜像 state.vzsave），请先启动并彻底关机后再${op}`;
  }
  if (vmState === 'downloading' || vmState === 'installing') {
    return `虚拟机正在安装中，无法${op}`;
  }
  return `仅在虚拟机彻底关机（stopped）时才允许${op}（当前状态：${vmState}）`;
}

export interface VmDiskSnapshotManagerOptions {
  cloneBinaryPath?: string;
  maxSnapshots?: number;
}

export interface CreateVmSnapshotOptions {
  label?: string;
  isGolden?: boolean;
  vmState: VmLifecycleState;
}

export interface RestoreVmSnapshotOptions {
  vmState: VmLifecycleState;
}

export interface RestoreVmSnapshotResult {
  restoredSnapshotId: string;
  undoSnapshotId: string;
  restoredMeta: VmDiskSnapshotMeta;
  undoMeta: VmDiskSnapshotMeta;
}

/**
 * Millisecond APFS `clonefile(2)` golden-master snapshot & restore engine for isolated macOS VM bundles.
 *
 * Security & data-integrity invariants:
 * - Only operates when `vmState === 'stopped'` (refuses live/paused/suspended VM disks).
 * - Clones the complete VM triplet (`disk.img`, `AuxiliaryStorage.img`, `vm-config.json`) via
 *   `batonpass-clone` (`CLONE_NOFOLLOW`, < 2ms CoW) with a safe `O_NOFOLLOW` + `O_EXCL` copy fallback.
 * - Rejects symlinks, foreign-owned files, path traversal, and overly broad snapshot directories.
 * - Retains up to `maxSnapshots` (default 5) while NEVER auto-pruning `isGolden: true` golden masters.
 * - Always creates an automatic `pre-restore` undo snapshot before overwriting live VM files and
 *   keeps the restored golden snapshot intact for repeated rollbacks.
 */
export class VmDiskSnapshotManager {
  private readonly cloneBinaryPath: string;
  private readonly maxSnapshots: number;
  private lastTimestamp = 0;

  constructor(opts: VmDiskSnapshotManagerOptions = {}) {
    this.cloneBinaryPath = path.resolve(opts.cloneBinaryPath ?? defaultCloneBinaryPath());
    this.maxSnapshots = Math.max(
      1,
      Math.floor(opts.maxSnapshots ?? DEFAULT_MAX_VM_DISK_SNAPSHOTS),
    );
  }

  private nextTimestamp(): number {
    const now = Date.now();
    this.lastTimestamp = now > this.lastTimestamp ? now : this.lastTimestamp + 1;
    return this.lastTimestamp;
  }

  private async cloneOrCopyFile(
    srcPath: string,
    dstPath: string,
  ): Promise<'apfs_clonefile' | 'copy_fallback'> {
    assertOwnedRegularFile(srcPath, path.basename(srcPath));

    try {
      fs.lstatSync(dstPath);
      throw new Error(`Destination file already exists: ${dstPath}`);
    } catch (err) {
      if (!err || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    if (fs.existsSync(this.cloneBinaryPath)) {
      try {
        await execFilePromise(this.cloneBinaryPath, [srcPath, dstPath]);
        if (process.platform !== 'win32') {
          fs.chmodSync(dstPath, 0o600);
        }
        return 'apfs_clonefile';
      } catch {
        try {
          fs.unlinkSync(dstPath);
        } catch {
          // ignore partial destination
        }
      }
    }

    copyRegularFileSafe(srcPath, dstPath);
    return 'copy_fallback';
  }

  private resolveSafeSnapshotDir(vmDir: string, snapshotId: string): {
    snapshotsDir: string;
    snapDir: string;
  } {
    assertOwnedNonSymlinkDir(vmDir, 'VM directory');
    assertSafeSnapshotId(snapshotId);
    const snapshotsDir = path.join(vmDir, 'snapshots');
    assertOwnedNonSymlinkDir(snapshotsDir, 'snapshots root');
    const snapDir = path.join(snapshotsDir, snapshotId);
    if (path.dirname(snapDir) !== snapshotsDir) {
      throw new Error(`Snapshot path escapes snapshots directory: ${snapshotId}`);
    }
    return { snapshotsDir, snapDir };
  }

  private async createVmSnapshotInternal(
    vmDir: string,
    opts: {
      label?: string;
      isGolden: boolean;
      protectedSnapshotIds?: readonly string[];
    },
  ): Promise<VmDiskSnapshotMeta> {
    const resolvedVmDir = path.resolve(vmDir);
    const snapshotsDir = ensurePrivateSnapshotsDir(resolvedVmDir);

    // Verify all 3 VM bundle files exist and are current-user-owned non-symlink regular files
    const diskPath = path.join(resolvedVmDir, 'disk.img');
    const auxPath = path.join(resolvedVmDir, 'AuxiliaryStorage.img');
    const cfgPath = path.join(resolvedVmDir, 'vm-config.json');
    const diskSt = assertOwnedRegularFile(diskPath, 'disk.img');
    assertOwnedRegularFile(auxPath, 'AuxiliaryStorage.img');
    assertOwnedRegularFile(cfgPath, 'vm-config.json');

    const cfgJson = readSmallOwnedJson(cfgPath, 'vm-config.json');
    if (!cfgJson) {
      throw new Error(`无法读取有效的 vm-config.json：${cfgPath}`);
    }
    const macosVersion =
      typeof cfgJson.macosVersion === 'string' && cfgJson.macosVersion.trim()
        ? cfgJson.macosVersion.trim()
        : undefined;

    const createdAt = this.nextTimestamp();
    const snapshotId = `vmsnap_${createdAt}_${crypto.randomBytes(4).toString('hex')}`;
    const stagingDir = path.join(
      snapshotsDir,
      `.tmp_${process.pid}_${crypto.randomBytes(6).toString('hex')}`,
    );
    const finalDir = path.join(snapshotsDir, snapshotId);

    const rawLabel = typeof opts.label === 'string' ? opts.label.trim() : '';
    const label = (rawLabel || (opts.isGolden ? '干净母盘' : '整机快照')).slice(0, 80);

    try {
      fs.mkdirSync(stagingDir, { mode: 0o700 });
      if (process.platform !== 'win32') {
        fs.chmodSync(stagingDir, 0o700);
      }

      let allApfsClone = true;
      for (const fileName of VM_BUNDLE_FILES) {
        const method = await this.cloneOrCopyFile(
          path.join(resolvedVmDir, fileName),
          path.join(stagingDir, fileName),
        );
        if (method !== 'apfs_clonefile') {
          allApfsClone = false;
        }
      }

      const meta: VmDiskSnapshotMeta = {
        snapshotId,
        label,
        createdAt,
        diskBytes: measureSparseDiskBytes(diskSt),
        method: allApfsClone ? 'apfs_clonefile' : 'copy_fallback',
        ...(macosVersion ? { macosVersion } : {}),
        hasAuxiliaryStorage: true,
        isGolden: opts.isGolden,
      };
      writePrivateMetaJson(path.join(stagingDir, 'meta.json'), meta);

      fs.renameSync(stagingDir, finalDir);

      this.pruneSnapshots(resolvedVmDir, [snapshotId, ...(opts.protectedSnapshotIds ?? [])]);
      return meta;
    } catch (err) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
      throw err;
    }
  }

  /**
   * Creates an APFS CoW golden-master or regular snapshot of a stopped macOS VM bundle.
   * Refuses live/paused/suspended VMs and refuses bundles with a leftover `state.vzsave`.
   */
  async createVmSnapshot(
    vmDir: string,
    opts: CreateVmSnapshotOptions,
  ): Promise<VmDiskSnapshotMeta> {
    if (opts.vmState !== 'stopped') {
      throw new Error(formatBlockedStateError(opts.vmState, 'create'));
    }

    const resolvedVmDir = path.resolve(vmDir);
    assertOwnedNonSymlinkDir(resolvedVmDir, 'VM directory');

    // Hard safety gate: refuse creating a snapshot while a suspended RAM image exists
    const savePath = path.join(resolvedVmDir, 'state.vzsave');
    try {
      fs.lstatSync(savePath);
      throw new Error(
        '检测到挂起内存状态文件 state.vzsave，为防止磁盘与内存镜像不一致，请先启动并彻底关机后再创建干净母盘快照',
      );
    } catch (err) {
      if (!err || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    return await this.createVmSnapshotInternal(resolvedVmDir, {
      label: opts.label,
      isGolden: Boolean(opts.isGolden),
    });
  }

  /**
   * Lists valid VM disk snapshots in `<vmDir>/snapshots/` sorted newest-first.
   */
  listVmSnapshots(vmDir: string): VmDiskSnapshotMeta[] {
    const resolvedVmDir = path.resolve(vmDir);
    const snapshotsDir = path.join(resolvedVmDir, 'snapshots');
    let entries: string[];
    try {
      assertOwnedNonSymlinkDir(resolvedVmDir, 'VM directory');
      assertOwnedNonSymlinkDir(snapshotsDir, 'snapshots root');
      entries = fs.readdirSync(snapshotsDir);
    } catch {
      return [];
    }

    const metas: VmDiskSnapshotMeta[] = [];
    for (const dirName of entries) {
      if (!SAFE_SNAPSHOT_ID_RE.test(dirName)) continue;
      const snapDir = path.join(snapshotsDir, dirName);
      try {
        assertOwnedNonSymlinkDir(snapDir, `snapshot ${dirName}`);
      } catch {
        continue;
      }
      const meta = parseSnapshotMeta(
        readSmallOwnedJson(path.join(snapDir, 'meta.json'), 'meta.json'),
      );
      if (meta && meta.snapshotId === dirName) {
        metas.push(meta);
      }
    }

    metas.sort((a, b) => b.createdAt - a.createdAt || b.snapshotId.localeCompare(a.snapshotId));
    return metas;
  }

  /**
   * Restores a stopped macOS VM from a saved snapshot while preserving the snapshot itself
   * (so golden masters can be restored repeatedly) and automatically taking a `pre-restore` undo snapshot.
   */
  async restoreVmSnapshot(
    vmDir: string,
    snapshotId: string,
    opts: RestoreVmSnapshotOptions,
  ): Promise<RestoreVmSnapshotResult> {
    if (opts.vmState !== 'stopped') {
      throw new Error(formatBlockedStateError(opts.vmState, 'restore'));
    }

    const resolvedVmDir = path.resolve(vmDir);
    const { snapDir } = this.resolveSafeSnapshotDir(resolvedVmDir, snapshotId);
    assertOwnedNonSymlinkDir(snapDir, `snapshot ${snapshotId}`);

    const restoredMeta = parseSnapshotMeta(
      readSmallOwnedJson(path.join(snapDir, 'meta.json'), 'meta.json'),
    );
    if (!restoredMeta || restoredMeta.snapshotId !== snapshotId) {
      throw new Error(`无效或已损坏的整机快照元数据：${snapshotId}`);
    }

    // Validate snapshot triplet integrity before touching live VM files
    for (const fileName of VM_BUNDLE_FILES) {
      assertOwnedRegularFile(path.join(snapDir, fileName), `snapshot ${fileName}`);
    }

    // Validate live files are non-symlink owned regular files (prevents symlink overwrite attacks)
    for (const fileName of VM_BUNDLE_FILES) {
      assertOwnedRegularFile(path.join(resolvedVmDir, fileName), `live ${fileName}`);
    }

    // Safely remove any stale state.vzsave so restored disk never collides with an old RAM dump
    const savePath = path.join(resolvedVmDir, 'state.vzsave');
    try {
      const saveSt = fs.lstatSync(savePath);
      if (saveSt.isSymbolicLink() || !saveSt.isFile()) {
        throw new Error(`Refusing unsafe symlink or non-regular state.vzsave: ${savePath}`);
      }
      if (typeof process.getuid === 'function' && saveSt.uid !== process.getuid()) {
        throw new Error(`Refusing to remove foreign-owned state.vzsave: ${savePath}`);
      }
      fs.unlinkSync(savePath);
    } catch (err) {
      if (!err || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    // Step 1: Automatically snapshot the current live VM as a non-golden undo backup,
    // protecting `snapshotId` from pruning even if it is the oldest non-golden snapshot.
    const undoMeta = await this.createVmSnapshotInternal(resolvedVmDir, {
      label: '还原前自动备份',
      isGolden: false,
      protectedSnapshotIds: [snapshotId],
    });

    // Step 2: Stage all 3 cloned files into temp paths in vmDir BEFORE committing any rename,
    // keeping the source snapshot 100% intact for repeatable restores.
    const staged: Array<{ fileName: string; tmpPath: string; livePath: string }> = [];
    const randSuffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    try {
      for (const fileName of VM_BUNDLE_FILES) {
        const srcFile = path.join(snapDir, fileName);
        const livePath = path.join(resolvedVmDir, fileName);
        const tmpPath = path.join(resolvedVmDir, `.restore.${fileName}.${randSuffix}.tmp`);
        await this.cloneOrCopyFile(srcFile, tmpPath);
        staged.push({ fileName, tmpPath, livePath });
      }

      // Re-verify live targets immediately prior to rename, committing vm-config.json LAST
      for (const entry of staged) {
        assertOwnedRegularFile(entry.livePath, `live ${entry.fileName}`);
      }
      for (const entry of staged) {
        fs.renameSync(entry.tmpPath, entry.livePath);
      }
    } catch (err) {
      for (const entry of staged) {
        try {
          fs.unlinkSync(entry.tmpPath);
        } catch {
          // ignore
        }
      }
      throw err;
    }

    return {
      restoredSnapshotId: snapshotId,
      undoSnapshotId: undoMeta.snapshotId,
      restoredMeta,
      undoMeta,
    };
  }

  /**
   * Deletes a specific VM snapshot with strict anti-traversal and non-symlink verification.
   */
  deleteVmSnapshot(vmDir: string, snapshotId: string): boolean {
    const resolvedVmDir = path.resolve(vmDir);
    assertOwnedNonSymlinkDir(resolvedVmDir, 'VM directory');
    assertSafeSnapshotId(snapshotId);

    const snapshotsDir = path.join(resolvedVmDir, 'snapshots');
    try {
      assertOwnedNonSymlinkDir(snapshotsDir, 'snapshots root');
    } catch (err) {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw err;
    }

    const snapDir = path.join(snapshotsDir, snapshotId);
    if (path.dirname(snapDir) !== snapshotsDir) {
      throw new Error(`Snapshot path escapes snapshots directory: ${snapshotId}`);
    }

    try {
      assertOwnedNonSymlinkDir(snapDir, `snapshot ${snapshotId}`);
    } catch (err) {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw err;
    }

    fs.rmSync(snapDir, { recursive: true, force: true });
    return true;
  }

  /**
   * Prunes oldest non-golden, non-protected snapshots whenever total count exceeds `maxSnapshots`.
   * NEVER deletes any snapshot marked `isGolden: true`.
   */
  private pruneSnapshots(vmDir: string, protectedSnapshotIds: readonly string[]): number {
    const all = this.listVmSnapshots(vmDir);
    const protectedSet = new Set(protectedSnapshotIds);
    const remaining = [...all];
    let removed = 0;

    while (remaining.length > this.maxSnapshots) {
      // Find the oldest entry (from end of newest-first list) that is neither golden nor protected
      let victimIdx = -1;
      for (let i = remaining.length - 1; i >= 0; i -= 1) {
        const candidate = remaining[i]!;
        if (!candidate.isGolden && !protectedSet.has(candidate.snapshotId)) {
          victimIdx = i;
          break;
        }
      }
      if (victimIdx === -1) {
        break;
      }

      const [victim] = remaining.splice(victimIdx, 1);
      if (!victim) break;
      try {
        if (this.deleteVmSnapshot(vmDir, victim.snapshotId)) {
          removed += 1;
        }
      } catch {
        // ignore individual prune errors
      }
    }

    return removed;
  }
}
