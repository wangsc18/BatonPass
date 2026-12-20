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
import { writeAllFdSync } from './file-membrane.js';
import { validateHostFolderForGrant } from './folder-sandbox.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';

export const DEFAULT_SNAPSHOTS_DIR = path.join(DEFAULT_USER_STATE_DIR, 'snapshots');
export const DEFAULT_MAX_SNAPSHOTS_PER_GRANT = 5;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

export type RestoreErrorCode =
  | 'RESTORE_DRIFT_CONFLICT'
  | 'PROTECTED_SUBTREE_CONFLICT'
  | 'RESTORE_VERIFY_FAILED'
  | 'RESTORE_IO_ERROR';

export class RestoreError extends Error {
  readonly code: RestoreErrorCode;
  readonly hasMutatedDisk: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: RestoreErrorCode,
    message: string,
    opts?: { hasMutatedDisk?: boolean; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
    this.hasMutatedDisk = opts?.hasMutatedDisk === true;
    this.details = opts?.details;
  }
}

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

/**
 * Case-insensitive + Unicode NFC check for protected `.git` directory/file segments,
 * preventing macOS APFS case-folding or NFD/NFC collisions from overwriting Git metadata.
 */
export function isProtectedGitSegment(segment: string): boolean {
  return segment.normalize('NFC').toLowerCase() === '.git';
}

function pathHasProtectedGitSegment(relPath: string): boolean {
  return relPath.split('/').some((seg) => isProtectedGitSegment(seg));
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

function copyFileNoFollowToExclusive(srcFile: string, dstFile: string, mode: number): void {
  const srcFd = fs.openSync(srcFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const dstFd = fs.openSync(
      dstFile,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      mode & 0o777,
    );
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      let n = 0;
      while ((n = fs.readSync(srcFd, buf, 0, buf.length, null)) > 0) {
        writeAllFdSync(dstFd, buf, n);
      }
      if (typeof process.getuid === 'function') {
        fs.fchmodSync(dstFd, mode & 0o777);
      }
    } finally {
      fs.closeSync(dstFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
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
      copyFileNoFollowToExclusive(srcPath, dstPath, st.mode);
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
      const st = fs.lstatSync(full);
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
  mode: number;
}

/**
 * Collects all non-`.git` regular files and symlinks beneath `rootDir`.
 * Fail-closed on filesystem read/stat errors so partial unreadable trees are never silently treated as clean.
 */
function collectNonGitEntries(rootDir: string): Map<string, TreeEntryInfo> {
  const result = new Map<string, TreeEntryInfo>();
  const walk = (absDir: string, relPrefix: string) => {
    const entries = fs.readdirSync(absDir);
    for (const name of entries) {
      if (isProtectedGitSegment(name)) continue;
      const absPath = path.join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink()) {
        result.set(relPath, {
          kind: 'symlink',
          size: 0,
          linkTarget: fs.readlinkSync(absPath),
          absPath,
          mode: st.mode & 0o777,
        });
      } else if (st.isFile()) {
        result.set(relPath, {
          kind: 'file',
          size: st.size,
          absPath,
          mode: st.mode & 0o777,
        });
      } else if (st.isDirectory()) {
        walk(absPath, relPath);
      }
    }
  };
  walk(rootDir, '');
  return result;
}

/**
 * Checks recursively (without following symlinks) whether `absDir` contains any `.git` entry
 * (case-insensitive / Unicode NFC), protecting both top-level and nested Git repositories.
 */
function containsProtectedGitSubtree(absDir: string): boolean {
  const st = fs.lstatSync(absDir);
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  const entries = fs.readdirSync(absDir);
  for (const name of entries) {
    if (isProtectedGitSegment(name)) return true;
    const child = path.join(absDir, name);
    const childSt = fs.lstatSync(child);
    if (!childSt.isSymbolicLink() && childSt.isDirectory()) {
      if (containsProtectedGitSubtree(child)) return true;
    }
  }
  return false;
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

function computeDiffFromEntries(
  snapEntries: Map<string, TreeEntryInfo>,
  curEntries: Map<string, TreeEntryInfo>,
): FolderDiffSummary {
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
      if (isProtectedGitSegment(name)) {
        hasRemaining = true;
        continue;
      }
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      const st = fs.lstatSync(absChild);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const childHasContent = walk(absChild, relChild);
        const snapSibling = path.join(snapshotDir, relChild);
        let existedInSnapAsDir = false;
        try {
          const snapSt = fs.lstatSync(snapSibling);
          existedInSnapAsDir = !snapSt.isSymbolicLink() && snapSt.isDirectory();
        } catch {
          existedInSnapAsDir = false;
        }
        if (!childHasContent && !existedInSnapAsDir) {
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

/**
 * Removes an empty (possibly nested-empty) directory tree without following symlinks and
 * strictly refusing if ANY regular file, symlink, or `.git` entry exists inside.
 */
function removeVerifiedEmptyNonGitDirTree(absDir: string, hasMutatedDisk: boolean): void {
  const st = fs.lstatSync(absDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new RestoreError(
      'RESTORE_DRIFT_CONFLICT',
      `Target directory changed type unexpectedly before replacement: ${absDir}`,
      { hasMutatedDisk },
    );
  }
  const entries = fs.readdirSync(absDir);
  for (const name of entries) {
    if (isProtectedGitSegment(name)) {
      throw new RestoreError(
        'PROTECTED_SUBTREE_CONFLICT',
        `Refusing to replace directory containing protected .git subtree: ${absDir}`,
        { hasMutatedDisk },
      );
    }
    const child = path.join(absDir, name);
    const childSt = fs.lstatSync(child);
    if (childSt.isSymbolicLink() || !childSt.isDirectory()) {
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Concurrent new entry detected inside directory scheduled for file replacement: ${name}`,
        { hasMutatedDisk },
      );
    }
    removeVerifiedEmptyNonGitDirTree(child, hasMutatedDisk);
  }
  fs.rmdirSync(absDir);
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

type PlannedEntryFingerprint =
  | { kind: 'absent' }
  | { kind: 'file'; size: number; sha256: string }
  | { kind: 'symlink'; linkTarget: string }
  | { kind: 'directory' }
  | { kind: 'behind_planned_deleted_ancestor'; ancestorRelPath: string };

interface PlannedDeleteItem {
  readonly relPath: string;
  readonly segs: readonly string[];
  readonly baseline: Extract<PlannedEntryFingerprint, { kind: 'file' | 'symlink' }>;
}

interface PlannedRestoreItem {
  readonly relPath: string;
  readonly segs: readonly string[];
  readonly op: 'modify' | 'create';
  readonly baseline: PlannedEntryFingerprint;
  readonly snapEntry: TreeEntryInfo;
}

interface ImmutableRestorePlan {
  readonly rootDev: number;
  readonly rootIno: number;
  readonly diff: FolderDiffSummary;
  readonly deleteItems: readonly PlannedDeleteItem[];
  readonly restoreItems: readonly PlannedRestoreItem[];
}

function captureBaselineFingerprint(absPath: string): PlannedEntryFingerprint {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { kind: 'absent' };
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    return { kind: 'symlink', linkTarget: fs.readlinkSync(absPath) };
  }
  if (st.isFile()) {
    return { kind: 'file', size: st.size, sha256: hashFileSha256(absPath) };
  }
  if (st.isDirectory()) {
    return { kind: 'directory' };
  }
  throw new RestoreError(
    'RESTORE_IO_ERROR',
    `Unsupported special file encountered during restore planning: ${absPath}`,
    { hasMutatedDisk: false },
  );
}

function assertFingerprintMatchesLive(
  absPath: string,
  relPath: string,
  expected: PlannedEntryFingerprint,
  hasMutatedDisk: boolean,
): void {
  if (expected.kind === 'behind_planned_deleted_ancestor') {
    // Ancestor was a planned-deleted file/symlink; now that step 3 deleted it, dst must be absent.
    try {
      fs.lstatSync(absPath);
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Concurrent write created unexpected entry at "${relPath}" after deleting planned ancestor`,
        { hasMutatedDisk, details: { relPath } },
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
  }

  let liveSt: fs.Stats;
  try {
    liveSt = fs.lstatSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (expected.kind === 'absent') return;
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Concurrent deletion detected on "${relPath}" (expected ${expected.kind}, now absent)`,
        { hasMutatedDisk, details: { relPath, expectedKind: expected.kind, liveKind: 'absent' } },
      );
    }
    throw err;
  }

  if (expected.kind === 'absent') {
    throw new RestoreError(
      'RESTORE_DRIFT_CONFLICT',
      `Concurrent creation detected on "${relPath}" (expected absent, now exists)`,
      { hasMutatedDisk, details: { relPath, expectedKind: 'absent' } },
    );
  }

  if (expected.kind === 'symlink') {
    if (!liveSt.isSymbolicLink() || fs.readlinkSync(absPath) !== expected.linkTarget) {
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Concurrent symlink drift detected on "${relPath}"`,
        { hasMutatedDisk, details: { relPath, expectedKind: 'symlink' } },
      );
    }
    return;
  }

  if (expected.kind === 'file') {
    if (liveSt.isSymbolicLink() || !liveSt.isFile()) {
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Concurrent file-type drift detected on "${relPath}" (expected file)`,
        { hasMutatedDisk, details: { relPath, expectedKind: 'file' } },
      );
    }
    if (liveSt.size !== expected.size || hashFileSha256(absPath) !== expected.sha256) {
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Concurrent edit detected on "${relPath}" (SHA-256/size drifted since restore plan; preserving live edit)`,
        { hasMutatedDisk, details: { relPath, expectedSha256: expected.sha256 } },
      );
    }
    return;
  }

  if (expected.kind === 'directory') {
    if (liveSt.isSymbolicLink() || !liveSt.isDirectory()) {
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Concurrent directory-type drift detected on "${relPath}"`,
        { hasMutatedDisk, details: { relPath, expectedKind: 'directory' } },
      );
    }
    if (containsProtectedGitSubtree(absPath)) {
      throw new RestoreError(
        'PROTECTED_SUBTREE_CONFLICT',
        `Refusing to replace directory "${relPath}" containing protected .git subtree`,
        { hasMutatedDisk, details: { relPath } },
      );
    }
  }
}

function buildImmutableRestorePlan(
  canonicalHost: string,
  expectedDataDir: string,
): ImmutableRestorePlan {
  const rootStat = fs.lstatSync(canonicalHost);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new RestoreError(
      'RESTORE_IO_ERROR',
      `Current host path must be a non-symlink directory: ${canonicalHost}`,
      { hasMutatedDisk: false },
    );
  }

  const snapEntries = collectNonGitEntries(expectedDataDir);
  const curEntries = collectNonGitEntries(canonicalHost);
  const diff = computeDiffFromEntries(snapEntries, curEntries);

  const plannedDeleteRelSet = new Set<string>();
  const deleteItems: PlannedDeleteItem[] = [];

  for (const relPath of diff.added) {
    const segs = relPath.split('/');
    if (segs.includes('..') || pathHasProtectedGitSegment(relPath)) {
      throw new RestoreError(
        'PROTECTED_SUBTREE_CONFLICT',
        `Refusing unsafe or protected delete path: "${relPath}"`,
        { hasMutatedDisk: false, details: { relPath } },
      );
    }
    if (hasSymlinkParentInsideRoot(canonicalHost, segs)) {
      throw new RestoreError(
        'RESTORE_IO_ERROR',
        `Refusing to delete "${relPath}" through a symlink parent directory`,
        { hasMutatedDisk: false, details: { relPath } },
      );
    }
    const absTarget = path.join(canonicalHost, ...segs);
    const fp = captureBaselineFingerprint(absTarget);
    if (fp.kind !== 'file' && fp.kind !== 'symlink') {
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Planned delete entry "${relPath}" changed type during planning (${fp.kind})`,
        { hasMutatedDisk: false, details: { relPath } },
      );
    }
    plannedDeleteRelSet.add(relPath);
    deleteItems.push({ relPath, segs, baseline: fp });
  }

  const restoreItems: PlannedRestoreItem[] = [];
  const toRestoreEntries: Array<{ relPath: string; op: 'modify' | 'create' }> = [
    ...diff.modified.map((relPath) => ({ relPath, op: 'modify' as const })),
    ...diff.deleted.map((relPath) => ({ relPath, op: 'create' as const })),
  ];

  for (const { relPath, op } of toRestoreEntries) {
    const segs = relPath.split('/');
    if (segs.includes('..') || pathHasProtectedGitSegment(relPath)) {
      throw new RestoreError(
        'PROTECTED_SUBTREE_CONFLICT',
        `Refusing unsafe or protected restore path: "${relPath}"`,
        { hasMutatedDisk: false, details: { relPath } },
      );
    }
    const snapEntry = snapEntries.get(relPath);
    if (!snapEntry) {
      throw new RestoreError(
        'RESTORE_IO_ERROR',
        `Snapshot entry missing for planned restore path "${relPath}"`,
        { hasMutatedDisk: false, details: { relPath } },
      );
    }

    // Inspect ancestors FIRST without traversing through any symlink or non-directory ancestor
    let blockedByPlannedDeletedAncestor: string | null = null;
    let curAbs = canonicalHost;
    for (let i = 0; i < segs.length - 1; i += 1) {
      const seg = segs[i]!;
      if (isProtectedGitSegment(seg)) {
        throw new RestoreError(
          'PROTECTED_SUBTREE_CONFLICT',
          `Refusing restore inside protected .git ancestor: "${relPath}"`,
          { hasMutatedDisk: false, details: { relPath } },
        );
      }
      curAbs = path.join(curAbs, seg);
      const ancRel = segs.slice(0, i + 1).join('/');
      let ancSt: fs.Stats | null = null;
      try {
        ancSt = fs.lstatSync(curAbs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      if (!ancSt) {
        // Missing intermediate dir — will be created during restore
        break;
      }
      if (ancSt.isSymbolicLink() || !ancSt.isDirectory()) {
        if (plannedDeleteRelSet.has(ancRel)) {
          // Safe file/symlink-to-dir pivot (e.g. symlink replaced dir, scheduled for unlink in step 3)
          blockedByPlannedDeletedAncestor = ancRel;
          break;
        }
        throw new RestoreError(
          'PROTECTED_SUBTREE_CONFLICT',
          `Ancestor "${ancRel}" has conflicting non-directory type blocking restore of "${relPath}"`,
          { hasMutatedDisk: false, details: { relPath, ancestor: ancRel } },
        );
      }
    }

    let baseline: PlannedEntryFingerprint;
    if (blockedByPlannedDeletedAncestor) {
      baseline = {
        kind: 'behind_planned_deleted_ancestor',
        ancestorRelPath: blockedByPlannedDeletedAncestor,
      };
    } else {
      const absDst = path.join(canonicalHost, ...segs);
      baseline = captureBaselineFingerprint(absDst);
      // Explicit P0-3 check: if snapshot wants a file/symlink at `relPath` but live host has a directory
      // at `relPath` that contains ANY `.git` subtree (including nested repos / case-insensitive `.GIT`),
      // REJECT immediately before mutating a single byte on disk!
      if (baseline.kind === 'directory' && containsProtectedGitSubtree(absDst)) {
        throw new RestoreError(
          'PROTECTED_SUBTREE_CONFLICT',
          `Refusing file↔dir type conflict at "${relPath}" that would overwrite a protected .git subtree`,
          { hasMutatedDisk: false, details: { relPath } },
        );
      }
    }

    restoreItems.push({
      relPath,
      segs,
      op,
      baseline,
      snapEntry,
    });
  }

  return Object.freeze({
    rootDev: rootStat.dev,
    rootIno: rootStat.ino,
    diff,
    deleteItems: Object.freeze(deleteItems),
    restoreItems: Object.freeze(restoreItems),
  });
}

function ensureRealDirsInsideRootStrict(
  rootDir: string,
  dirSegs: readonly string[],
  hasMutatedDisk: boolean,
): void {
  let cur = rootDir;
  for (const seg of dirSegs) {
    if (isProtectedGitSegment(seg)) {
      throw new RestoreError(
        'PROTECTED_SUBTREE_CONFLICT',
        `Refusing to mutate protected .git ancestor segment "${seg}"`,
        { hasMutatedDisk },
      );
    }
    cur = path.join(cur, seg);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (!st) {
      fs.mkdirSync(cur);
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new RestoreError(
        'RESTORE_DRIFT_CONFLICT',
        `Concurrent ancestor type drift detected at "${cur}" (expected real directory)`,
        { hasMutatedDisk },
      );
    }
  }
}

export interface ApfsFolderTimeMachineOptions {
  snapshotsDir?: string;
  cloneBinaryPath?: string;
  maxSnapshotsPerGrant?: number;
  homeDir?: string;
}

export interface RestoreSnapshotOptions {
  protectedSnapshotIds?: string[];
  /** Optional pre-pinned undo snapshot already captured & journaled by `WorkspaceCoordinator`. */
  prePinnedUndoSnapshot?: FolderSnapshotMeta;
  /** Optional hook invoked after building the immutable plan & undo snapshot, right before mutating disk (for tests). */
  beforeMutateHook?: () => Promise<void> | void;
}

export interface RestoreSnapshotResult {
  diff: FolderDiffSummary;
  undoSnapshot: FolderSnapshotMeta;
  restoredFrom: FolderSnapshotMeta;
  verified: boolean;
  verifiedDiff: FolderDiffSummary;
}

/**
 * Native APFS `clonefile` Time Machine for authorized `rw` shared host folders.
 * - Uses `packages/macos-vm/bin/batonpass-clone` (`clonefile(src, dst, CLONE_NOFOLLOW)`) for
 *   millisecond, near-zero-disk CoW snapshots; falls back safely to non-symlink-following copy.
 * - Retains the newest N snapshots per grant (`default 5`) and auto-prunes older ones.
 * - Protects `.git/` (top-level and nested, case-insensitive / Unicode NFC) from ever being
 *   overwritten or deleted during diff/restore, rejecting file↔dir ancestor conflicts upfront.
 * - P0-3 Consistency Protection: builds an immutable restore plan (with baseline SHA-256/type/size),
 *   re-verifies live entries before every write/delete (throwing `RESTORE_DRIFT_CONFLICT` on concurrent
 *   edits instead of silently overwriting), never swallows I/O errors, and performs a terminal
 *   `previewDiff` verification returning `verified: true`.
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

  private async writeFileAtomically(srcFile: string, dstFile: string, mode: number): Promise<void> {
    const parent = path.dirname(dstFile);
    const tmpDst = path.join(
      parent,
      `.bp-restore.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      let cloned = false;
      if (fs.existsSync(this.cloneBinaryPath)) {
        try {
          await execFilePromise(this.cloneBinaryPath, [srcFile, tmpDst]);
          cloned = true;
        } catch {
          try {
            fs.rmSync(tmpDst, { recursive: true, force: true });
          } catch {}
          cloned = false;
        }
      }
      if (!cloned) {
        copyFileNoFollowToExclusive(srcFile, tmpDst, mode);
      }
      fs.renameSync(tmpDst, dstFile);
    } catch (err) {
      try {
        fs.rmSync(tmpDst, { recursive: true, force: true });
      } catch {}
      throw err;
    }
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
    return computeDiffFromEntries(snapEntries, curEntries);
  }

  /**
   * Restores a shared host folder back to `snapshotId` with P0-3 consistency guarantees:
   * 1. Verifies `grant.hostPath` is still outside security redlines and not a symlink.
   * 2. Builds an immutable restore plan BEFORE mutating disk (recording baseline SHA-256/type/size
   *    and explicitly rejecting any file↔dir ancestor conflict that would touch a `.git` subtree).
   * 3. Captures (or reuses pre-pinned) undo snapshot protecting `snapshotId` + active timeline checkpoints.
   * 4. Re-verifies root identity and every planned target against the immutable baseline BEFORE
   *    deleting or writing; concurrent drift throws `RestoreError('RESTORE_DRIFT_CONFLICT')`.
   * 5. Never swallows delete/clone/copy errors and performs a terminal `previewDiff` confirming
   *    non-`.git` diff is strictly empty (`verified: true`).
   */
  async restoreSnapshot(
    grant: SharedFolderGrant,
    snapshotId: string,
    opts?: RestoreSnapshotOptions,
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

    // 1. Build immutable restore plan BEFORE mutating disk (checks .git subtree conflicts + records SHA-256 baselines)
    const plan = buildImmutableRestorePlan(canonicalHost, expectedDataDir);

    // 2. Auto pre-restore safety backup (or reuse pre-pinned undo snapshot from WorkspaceCoordinator)
    const undoSnapshot =
      opts?.prePinnedUndoSnapshot ??
      (await this.createSnapshot(grant, `pre-restore-${snapshotId}`, {
        protectedSnapshotIds: [snapshotId, ...(opts?.protectedSnapshotIds ?? [])],
      }));

    if (opts?.beforeMutateHook) {
      await opts.beforeMutateHook();
    }

    let hasMutatedDisk = false;

    const assertRootUnchanged = () => {
      const liveRoot = fs.lstatSync(canonicalHost);
      if (
        liveRoot.isSymbolicLink() ||
        !liveRoot.isDirectory() ||
        liveRoot.dev !== plan.rootDev ||
        liveRoot.ino !== plan.rootIno
      ) {
        throw new RestoreError(
          'RESTORE_DRIFT_CONFLICT',
          `Root shared folder identity changed during restore: ${canonicalHost}`,
          { hasMutatedDisk },
        );
      }
    };

    // 3. Full pre-mutation drift verification pass BEFORE mutating the first byte on disk
    assertRootUnchanged();
    for (const delItem of plan.deleteItems) {
      if (hasSymlinkParentInsideRoot(canonicalHost, delItem.segs)) {
        throw new RestoreError(
          'RESTORE_DRIFT_CONFLICT',
          `Symlink parent appeared above "${delItem.relPath}" before delete`,
          { hasMutatedDisk: false, details: { relPath: delItem.relPath } },
        );
      }
      const target = path.join(canonicalHost, ...delItem.segs);
      assertFingerprintMatchesLive(target, delItem.relPath, delItem.baseline, false);
    }
    for (const item of plan.restoreItems) {
      if (item.baseline.kind === 'behind_planned_deleted_ancestor') {
        continue;
      }
      const dst = path.join(canonicalHost, ...item.segs);
      assertFingerprintMatchesLive(dst, item.relPath, item.baseline, false);
    }

    // 4. Delete newly added entries (re-verifying each live entry immediately before unlink; NEVER swallowing errors)
    for (const delItem of plan.deleteItems) {
      assertRootUnchanged();
      if (hasSymlinkParentInsideRoot(canonicalHost, delItem.segs)) {
        throw new RestoreError(
          'RESTORE_DRIFT_CONFLICT',
          `Symlink parent appeared above "${delItem.relPath}" before delete`,
          { hasMutatedDisk, details: { relPath: delItem.relPath } },
        );
      }
      const target = path.join(canonicalHost, ...delItem.segs);
      assertFingerprintMatchesLive(target, delItem.relPath, delItem.baseline, hasMutatedDisk);
      fs.unlinkSync(target);
      hasMutatedDisk = true;
    }

    // 5. Restore modified and deleted entries from snapshot (re-verifying each live entry immediately before write)
    for (const item of plan.restoreItems) {
      assertRootUnchanged();
      const src = path.join(expectedDataDir, ...item.segs);
      const dst = path.join(canonicalHost, ...item.segs);

      const srcStat = fs.lstatSync(src);
      ensureRealDirsInsideRootStrict(canonicalHost, item.segs.slice(0, -1), hasMutatedDisk);

      // Re-verify live target against immutable baseline before replacing
      assertFingerprintMatchesLive(dst, item.relPath, item.baseline, hasMutatedDisk);

      if (item.baseline.kind === 'directory') {
        removeVerifiedEmptyNonGitDirTree(dst, hasMutatedDisk);
        hasMutatedDisk = true;
      }

      if (srcStat.isSymbolicLink()) {
        if (item.baseline.kind === 'file' || item.baseline.kind === 'symlink') {
          fs.unlinkSync(dst);
          hasMutatedDisk = true;
        }
        fs.symlinkSync(fs.readlinkSync(src), dst);
        hasMutatedDisk = true;
      } else if (srcStat.isFile()) {
        if (item.baseline.kind === 'symlink') {
          // Unlink existing symlink first so atomic rename replaces a symlink safely without edge-case ambiguity
          fs.unlinkSync(dst);
          hasMutatedDisk = true;
        }
        await this.writeFileAtomically(src, dst, srcStat.mode);
        hasMutatedDisk = true;
      } else {
        throw new RestoreError(
          'RESTORE_IO_ERROR',
          `Unsupported snapshot entry type at "${item.relPath}"`,
          { hasMutatedDisk, details: { relPath: item.relPath } },
        );
      }
    }

    // 6. Remove empty directories that did not exist in snapshot (strictly preserving .git!)
    removeEmptyNonGitDirs(canonicalHost, expectedDataDir);

    // 7. Terminal verification pass: confirm non-.git diff is strictly zero
    const verifiedDiff = this.previewDiff(canonicalHost, expectedDataDir);
    if (
      verifiedDiff.added.length > 0 ||
      verifiedDiff.modified.length > 0 ||
      verifiedDiff.deleted.length > 0
    ) {
      throw new RestoreError(
        'RESTORE_VERIFY_FAILED',
        `Post-restore verification failed: remaining non-.git diff (added=${verifiedDiff.added.length}, modified=${verifiedDiff.modified.length}, deleted=${verifiedDiff.deleted.length})`,
        { hasMutatedDisk: true, details: { verifiedDiff } },
      );
    }

    return {
      diff: plan.diff,
      undoSnapshot,
      restoredFrom: meta,
      verified: true,
      verifiedDiff,
    };
  }
}
