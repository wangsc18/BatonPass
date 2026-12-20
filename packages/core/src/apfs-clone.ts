import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  FolderDiffSummary,
  FolderSnapshotMeta,
  SharedFolderGrant,
} from '@batonpass/protocol';
import { validateHostFolderForGrant } from './folder-sandbox.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';

export const DEFAULT_SNAPSHOTS_DIR = path.join(DEFAULT_USER_STATE_DIR, 'snapshots');
export const DEFAULT_MAX_SNAPSHOTS_PER_GRANT = 5;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

function defaultCloneBinaryPath(): string {
  // Resolve sibling workspace binary `packages/macos-vm/bin/batonpass-clone` relative to `packages/core/dist/` or `src/`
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

/**
 * Safe recursive copy fallback when `batonpass-clone` is unavailable or target is on a
 * different filesystem (`EXDEV`). Strictly uses `lstatSync` and NEVER follows symlinks
 * (recreates symlinks verbatim via `symlinkSync` and skips FIFOs/sockets/devices).
 */
function copyDirectoryTreeSafe(srcDir: string, dstDir: string): void {
  const srcStat = fs.lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`Source must be a non-symlink directory: ${srcDir}`);
  }
  fs.mkdirSync(dstDir, { recursive: true, mode: srcStat.mode & 0o777 });

  const entries = fs.readdirSync(srcDir);
  for (const name of entries) {
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(srcPath);
      fs.symlinkSync(target, dstPath);
    } else if (st.isDirectory()) {
      copyDirectoryTreeSafe(srcPath, dstPath);
    } else if (st.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, st.mode & 0o777);
    }
    // Skip special files (FIFO / socket / block / char device) safely
  }
}

function measureTree(rootDir: string): { fileCount: number; totalBytes: number } {
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir);
    for (const name of entries) {
      const full = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        fileCount += 1;
      } else if (st.isFile()) {
        fileCount += 1;
        totalBytes += st.size;
      } else if (st.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(rootDir);
  return { fileCount, totalBytes };
}

interface TreeEntryInfo {
  kind: 'file' | 'symlink';
  size: number;
  linkTarget?: string;
  absPath: string;
}

function collectNonGitEntries(rootDir: string): Map<string, TreeEntryInfo> {
  const result = new Map<string, TreeEntryInfo>();
  const walk = (absDir: string, relPrefix: string) => {
    const entries = fs.readdirSync(absDir);
    for (const name of entries) {
      if (name === '.git') continue;
      const absPath = path.join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        result.set(relPath, {
          kind: 'symlink',
          size: 0,
          linkTarget: fs.readlinkSync(absPath),
          absPath,
        });
      } else if (st.isFile()) {
        result.set(relPath, {
          kind: 'file',
          size: st.size,
          absPath,
        });
      } else if (st.isDirectory()) {
        walk(absPath, relPath);
      }
    }
  };
  walk(rootDir, '');
  return result;
}

function hashFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function entriesDiffer(snapEntry: TreeEntryInfo, curEntry: TreeEntryInfo): boolean {
  if (snapEntry.kind !== curEntry.kind) return true;
  if (snapEntry.kind === 'symlink') {
    return snapEntry.linkTarget !== curEntry.linkTarget;
  }
  if (snapEntry.size !== curEntry.size) return true;
  return hashFileSha256(snapEntry.absPath) !== hashFileSha256(curEntry.absPath);
}

function writePrivateMetaJson(metaPath: string, meta: FolderSnapshotMeta): void {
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
  const fd = fs.openSync(tmpPath, flags, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    if (typeof process.getuid === 'function') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, metaPath);
}

function readPrivateMetaJson(metaPath: string): FolderSnapshotMeta | null {
  let fd: number | null = null;
  try {
    const lst = fs.lstatSync(metaPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    fd = fs.openSync(metaPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as Partial<FolderSnapshotMeta>;
    if (
      typeof parsed.snapshotId !== 'string' ||
      typeof parsed.grantId !== 'string' ||
      typeof parsed.hostPath !== 'string' ||
      typeof parsed.snapshotPath !== 'string' ||
      typeof parsed.createdAt !== 'number'
    ) {
      return null;
    }
    return parsed as FolderSnapshotMeta;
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

function removeEmptyNonGitDirs(rootDir: string, snapshotDir: string): void {
  const walk = (absDir: string, relPrefix: string): boolean => {
    const entries = fs.readdirSync(absDir);
    let hasRemaining = false;
    for (const name of entries) {
      if (name === '.git') {
        hasRemaining = true;
        continue;
      }
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absChild);
      } catch {
        continue;
      }
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const childHasContent = walk(absChild, relChild);
        const snapSibling = path.join(snapshotDir, relChild);
        const existedInSnap = fs.existsSync(snapSibling);
        if (!childHasContent && !existedInSnap) {
          fs.rmdirSync(absChild);
        } else {
          hasRemaining = true;
        }
      } else {
        hasRemaining = true;
      }
    }
    return hasRemaining;
  };
  walk(rootDir, '');
}

function hasSymlinkParentInsideRoot(rootDir: string, relSegs: readonly string[]): boolean {
  let cur = rootDir;
  for (let i = 0; i < relSegs.length - 1; i += 1) {
    cur = path.join(cur, relSegs[i]!);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function ensureRealDirsInsideRoot(rootDir: string, dirSegs: readonly string[]): void {
  let cur = rootDir;
  for (const seg of dirSegs) {
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        fs.rmSync(cur, { recursive: true, force: true });
        fs.mkdirSync(cur);
      }
    } catch {
      fs.mkdirSync(cur);
    }
  }
}

export interface ApfsFolderTimeMachineOptions {
  snapshotsDir?: string;
  cloneBinaryPath?: string;
  maxSnapshotsPerGrant?: number;
  homeDir?: string;
}

export interface RestoreSnapshotResult {
  diff: FolderDiffSummary;
  undoSnapshot: FolderSnapshotMeta;
  restoredFrom: FolderSnapshotMeta;
}

/**
 * Native APFS `clonefile` Time Machine for authorized `rw` shared host folders.
 * - Uses `packages/macos-vm/bin/batonpass-clone` (`clonefile(src, dst, CLONE_NOFOLLOW)`) for
 *   millisecond, near-zero-disk CoW snapshots; falls back safely to non-symlink-following copy.
 * - Retains the newest N snapshots per grant (`default 5`) and auto-prunes older ones.
 * - Protects `.git/` from ever being overwritten or deleted during diff/restore.
 * - Takes an automatic undo snapshot before every restore so human rollbacks are reversible.
 */
export class ApfsFolderTimeMachine {
  private readonly snapshotsDir: string;
  private readonly cloneBinaryPath: string;
  private readonly maxSnapshotsPerGrant: number;
  private readonly homeDir: string;

  constructor(opts: ApfsFolderTimeMachineOptions = {}) {
    this.snapshotsDir = path.resolve(opts.snapshotsDir ?? DEFAULT_SNAPSHOTS_DIR);
    this.cloneBinaryPath = path.resolve(opts.cloneBinaryPath ?? defaultCloneBinaryPath());
    this.maxSnapshotsPerGrant = Math.max(
      1,
      Math.floor(opts.maxSnapshotsPerGrant ?? DEFAULT_MAX_SNAPSHOTS_PER_GRANT),
    );
    this.homeDir = opts.homeDir ?? os.homedir();
  }

  private assertSafeHostDir(hostPath: string): string {
    const lst = fs.lstatSync(hostPath);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symlink shared folder path: ${hostPath}`);
    }
    if (!lst.isDirectory()) {
      throw new Error(`Shared folder path is not a directory: ${hostPath}`);
    }
    const check = validateHostFolderForGrant(hostPath, { homeDir: this.homeDir });
    if (!check.ok) {
      throw new Error(check.reason);
    }
    return check.canonicalPath;
  }

  private async cloneOrCopyTree(
    srcDir: string,
    dstDir: string,
  ): Promise<'apfs_clonefile' | 'copy_fallback'> {
    if (fs.existsSync(this.cloneBinaryPath)) {
      try {
        await execFilePromise(this.cloneBinaryPath, [srcDir, dstDir]);
        return 'apfs_clonefile';
      } catch {
        // Remove any partial destination before falling back to safe copy
        try {
          fs.rmSync(dstDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
    copyDirectoryTreeSafe(srcDir, dstDir);
    return 'copy_fallback';
  }

  async createSnapshot(
    grant: SharedFolderGrant,
    label?: string,
    opts?: { protectedSnapshotIds?: string[] },
  ): Promise<FolderSnapshotMeta> {
    assertSafeId(grant.id, 'grantId');
    const canonicalHost = this.assertSafeHostDir(grant.hostPath);

    ensurePrivateUserDir(this.snapshotsDir);
    const grantRoot = ensurePrivateUserDir(path.join(this.snapshotsDir, grant.id));

    const createdAt = Date.now();
    const snapshotId = `snap_${createdAt}_${crypto.randomBytes(4).toString('hex')}`;
    const snapEnvelope = ensurePrivateUserDir(path.join(grantRoot, snapshotId));
    const dataPath = path.join(snapEnvelope, 'data');

    const method = await this.cloneOrCopyTree(canonicalHost, dataPath);
    const { fileCount, totalBytes } = measureTree(dataPath);

    const meta: FolderSnapshotMeta = {
      snapshotId,
      grantId: grant.id,
      hostPath: canonicalHost,
      snapshotPath: dataPath,
      createdAt,
      ...(label ? { label } : {}),
      fileCount,
      totalBytes,
      method,
    };
    writePrivateMetaJson(path.join(snapEnvelope, 'meta.json'), meta);

    this.pruneSnapshots(grant.id, this.maxSnapshotsPerGrant, [
      snapshotId,
      ...(opts?.protectedSnapshotIds ?? []),
    ]);
    return meta;
  }

  listSnapshots(grantId: string): FolderSnapshotMeta[] {
    assertSafeId(grantId, 'grantId');
    const grantRoot = path.join(this.snapshotsDir, grantId);
    let entries: string[];
    try {
      const st = fs.lstatSync(grantRoot);
      if (st.isSymbolicLink() || !st.isDirectory()) return [];
      entries = fs.readdirSync(grantRoot);
    } catch {
      return [];
    }

    const metas: FolderSnapshotMeta[] = [];
    for (const dirName of entries) {
      if (!SAFE_ID_RE.test(dirName)) continue;
      const meta = readPrivateMetaJson(path.join(grantRoot, dirName, 'meta.json'));
      if (meta && meta.grantId === grantId && meta.snapshotId === dirName) {
        metas.push(meta);
      }
    }
    metas.sort((a, b) => b.createdAt - a.createdAt);
    return metas;
  }

  pruneSnapshots(
    grantId: string,
    keepCount: number = this.maxSnapshotsPerGrant,
    protectedSnapshotIds: readonly string[] = [],
  ): number {
    const all = this.listSnapshots(grantId);
    const protectedSet = new Set(protectedSnapshotIds);
    const keep = Math.max(1, keepCount);
    let removed = 0;

    for (let i = keep; i < all.length; i += 1) {
      const snap = all[i]!;
      if (protectedSet.has(snap.snapshotId)) continue;
      const envelope = path.join(this.snapshotsDir, grantId, snap.snapshotId);
      try {
        fs.rmSync(envelope, { recursive: true, force: true });
        removed += 1;
      } catch {
        // ignore
      }
    }
    return removed;
  }

  /**
   * Computes an exact diff between a snapshot baseline (`snapshotPath`) and the current
   * host directory (`hostPath`), skipping `.git/` completely (`skippedGit: true`).
   * - `added`: files present in `hostPath` now but absent in `snapshotPath`
   * - `modified`: files present in both whose contents/type/symlink target differ
   * - `deleted`: files present in `snapshotPath` but missing from `hostPath` now
   */
  previewDiff(hostPath: string, snapshotPath: string): FolderDiffSummary {
    const curStat = fs.lstatSync(hostPath);
    if (curStat.isSymbolicLink() || !curStat.isDirectory()) {
      throw new Error(`Current host path must be a non-symlink directory: ${hostPath}`);
    }
    const snapStat = fs.lstatSync(snapshotPath);
    if (snapStat.isSymbolicLink() || !snapStat.isDirectory()) {
      throw new Error(`Snapshot path must be a non-symlink directory: ${snapshotPath}`);
    }

    const snapEntries = collectNonGitEntries(snapshotPath);
    const curEntries = collectNonGitEntries(hostPath);

    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];

    for (const [relPath, curEntry] of curEntries.entries()) {
      const snapEntry = snapEntries.get(relPath);
      if (!snapEntry) {
        added.push(relPath);
      } else if (entriesDiffer(snapEntry, curEntry)) {
        modified.push(relPath);
      }
    }

    for (const relPath of snapEntries.keys()) {
      if (!curEntries.has(relPath)) {
        deleted.push(relPath);
      }
    }

    added.sort();
    modified.sort();
    deleted.sort();

    return { added, modified, deleted, skippedGit: true };
  }

  /**
   * Restores a shared host folder back to `snapshotId`:
   * 1. Verifies `grant.hostPath` is still outside security redlines and not a symlink.
   * 2. Captures an automatic pre-restore undo snapshot (protecting `snapshotId` from pruning).
   * 3. Restores all non-`.git` files/symlinks/directories cleanly without EVER touching `.git/`.
   */
  async restoreSnapshot(
    grant: SharedFolderGrant,
    snapshotId: string,
    opts?: { protectedSnapshotIds?: string[] },
  ): Promise<RestoreSnapshotResult> {
    assertSafeId(grant.id, 'grantId');
    assertSafeId(snapshotId, 'snapshotId');

    const canonicalHost = this.assertSafeHostDir(grant.hostPath);
    const snapEnvelope = path.join(this.snapshotsDir, grant.id, snapshotId);
    const meta = readPrivateMetaJson(path.join(snapEnvelope, 'meta.json'));
    if (!meta || meta.grantId !== grant.id || meta.snapshotId !== snapshotId) {
      throw new Error(`Snapshot "${snapshotId}" not found for folder grant "${grant.id}"`);
    }

    const expectedDataDir = path.join(snapEnvelope, 'data');
    if (path.resolve(meta.snapshotPath) !== path.resolve(expectedDataDir)) {
      throw new Error(`Snapshot metadata path mismatch for "${snapshotId}"`);
    }
    const snapDataStat = fs.lstatSync(expectedDataDir);
    if (snapDataStat.isSymbolicLink() || !snapDataStat.isDirectory()) {
      throw new Error(`Snapshot data directory is missing or unsafe: ${expectedDataDir}`);
    }

    // 1. Preview exact diff prior to mutating disk
    const diff = this.previewDiff(canonicalHost, expectedDataDir);

    // 2. Auto pre-restore safety backup (protect target snapshotId + active timeline checkpoints from N=5 pruning!)
    const undoSnapshot = await this.createSnapshot(grant, `pre-restore-${snapshotId}`, {
      protectedSnapshotIds: [snapshotId, ...(opts?.protectedSnapshotIds ?? [])],
    });

    // 3. Remove newly added files (never inside .git, never traversing symlink parents)
    for (const relPath of diff.added) {
      const segs = relPath.split('/');
      if (segs.includes('.git') || segs.includes('..')) continue;
      if (hasSymlinkParentInsideRoot(canonicalHost, segs)) continue;
      const target = path.join(canonicalHost, ...segs);
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }

    // 4. Restore modified and deleted entries from snapshot (never touching .git, never traversing symlinks)
    const toRestore = [...diff.modified, ...diff.deleted];
    for (const relPath of toRestore) {
      const segs = relPath.split('/');
      if (segs.includes('.git') || segs.includes('..')) continue;
      const src = path.join(expectedDataDir, ...segs);
      const dst = path.join(canonicalHost, ...segs);

      const srcStat = fs.lstatSync(src);
      ensureRealDirsInsideRoot(canonicalHost, segs.slice(0, -1));

      // Remove existing destination entry without following symlinks
      try {
        fs.lstatSync(dst);
        fs.rmSync(dst, { recursive: true, force: true });
      } catch {
        // dst doesn't exist
      }

      if (srcStat.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(src), dst);
      } else if (srcStat.isFile()) {
        let cloned = false;
        if (fs.existsSync(this.cloneBinaryPath)) {
          try {
            await execFilePromise(this.cloneBinaryPath, [src, dst]);
            cloned = true;
          } catch {
            cloned = false;
          }
        }
        if (!cloned) {
          fs.copyFileSync(src, dst);
          fs.chmodSync(dst, srcStat.mode & 0o777);
        }
      }
    }

    // 5. Remove any empty directories that didn't exist in snapshot (preserving .git!)
    removeEmptyNonGitDirs(canonicalHost, expectedDataDir);

    return {
      diff,
      undoSnapshot,
      restoredFrom: meta,
    };
  }
}
