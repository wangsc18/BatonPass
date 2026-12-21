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
import {
  extractManifestSha256SetStrictAsync,
  FastFsClient,
  hashRegularFileFastAsync,
  hashRegularFileFastSync,
  isProtectedGitSegment,
  readManifestV1File,
  readManifestV1FileAsync,
  writeAllFdSync,
  writeManifestV1AtomicAsync,
  yieldEventLoop,
  type ManifestEntry,
  type ManifestV1,
  type PathDiffPatch,
} from './fast-fs-client.js';
import { validateHostFolderForGrant } from './folder-sandbox.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';

export { isProtectedGitSegment, type PathDiffPatch } from './fast-fs-client.js';

export const DEFAULT_SNAPSHOTS_DIR = path.join(DEFAULT_USER_STATE_DIR, 'snapshots');
export const DEFAULT_MAX_SNAPSHOTS_PER_GRANT = 5;
export const DEFAULT_CAS_MANIFEST_THRESHOLD = 128;
export const DEFAULT_GC_GRACE_MS = 30_000;
export const CAS_MANIFEST_MARKER_FILENAME = '.batonpass-cas-manifest';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_MANIFEST_CACHE_ENTRIES = 32;

export type SnapshotStorageMode = 'auto' | 'materialized' | 'cas_manifest';
export type PreviewDiffMode = 'fast' | 'strict_hash';

export type RestoreErrorCode =
  | 'RESTORE_DRIFT_CONFLICT'
  | 'COMPENSATION_DRIFT_CONFLICT'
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

export type ResolvedSnapshotFile =
  | { kind: 'missing' }
  | { kind: 'symlink'; linkTarget: string }
  | { kind: 'directory' }
  | { kind: 'file'; absPath: string; size: number; mode: number; sha256?: string };

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

function pathHasProtectedGitSegment(relPath: string): boolean {
  return relPath.split('/').some((seg) => isProtectedGitSegment(seg));
}

function normalizeSafeRelPath(relPath: string): string[] | null {
  const cleaned = relPath.replaceAll('\\', '/').trim();
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const segs = cleaned.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return null;
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || seg.includes('\0')) return null;
  }
  return segs;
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

// ---- Bounded LRU Manifest Cache ----

interface CachedManifestEntry {
  cacheKey: string;
  manifest: ManifestV1;
}

const manifestCache = new Map<string, CachedManifestEntry>();

function loadManifestCached(manifestPath: string): ManifestV1 | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  const cacheKey = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  const hit = manifestCache.get(manifestPath);
  if (hit && hit.cacheKey === cacheKey) {
    // Refresh LRU recency
    manifestCache.delete(manifestPath);
    manifestCache.set(manifestPath, hit);
    return hit.manifest;
  }
  const parsed = readManifestV1File(manifestPath);
  if (!parsed) return null;
  manifestCache.set(manifestPath, { cacheKey, manifest: parsed });
  while (manifestCache.size > MAX_MANIFEST_CACHE_ENTRIES) {
    const oldest = manifestCache.keys().next().value;
    if (oldest === undefined) break;
    manifestCache.delete(oldest);
  }
  return parsed;
}

interface SnapshotLayout {
  isCas: boolean;
  envelopeDir: string;
  grantRoot: string;
  objectsDir: string;
  manifestPath: string | null;
  statIndexPath: string | null;
}

function inspectSnapshotLayout(snapshotPath: string): SnapshotLayout {
  const resolved = path.resolve(snapshotPath);
  const envelopeDir = path.dirname(resolved);
  const grantRoot = path.dirname(envelopeDir);
  const objectsDir = path.join(grantRoot, '_objects');

  let manifestPath: string | null = null;
  let statIndexPath: string | null = null;
  if (path.basename(resolved) === 'data') {
    const candidateManifest = path.join(envelopeDir, 'manifest.nul');
    try {
      const st = fs.lstatSync(candidateManifest);
      if (!st.isSymbolicLink() && st.isFile()) {
        manifestPath = candidateManifest;
      }
    } catch {}
    const candidateStatIndex = path.join(envelopeDir, 'stat-index.nul');
    try {
      const st = fs.lstatSync(candidateStatIndex);
      if (!st.isSymbolicLink() && st.isFile()) {
        statIndexPath = candidateStatIndex;
      }
    } catch {}
  }

  return {
    isCas: manifestPath !== null,
    envelopeDir,
    grantRoot,
    objectsDir,
    manifestPath,
    statIndexPath,
  };
}

async function inspectSnapshotLayoutAsync(snapshotPath: string): Promise<SnapshotLayout> {
  const resolved = path.resolve(snapshotPath);
  const envelopeDir = path.dirname(resolved);
  const grantRoot = path.dirname(envelopeDir);
  const objectsDir = path.join(grantRoot, '_objects');

  let manifestPath: string | null = null;
  let statIndexPath: string | null = null;
  if (path.basename(resolved) === 'data') {
    const candidateManifest = path.join(envelopeDir, 'manifest.nul');
    try {
      const st = await fs.promises.lstat(candidateManifest);
      if (!st.isSymbolicLink() && st.isFile()) {
        manifestPath = candidateManifest;
      }
    } catch {}
    const candidateStatIndex = path.join(envelopeDir, 'stat-index.nul');
    try {
      const st = await fs.promises.lstat(candidateStatIndex);
      if (!st.isSymbolicLink() && st.isFile()) {
        statIndexPath = candidateStatIndex;
      }
    } catch {}
  }

  return {
    isCas: manifestPath !== null,
    envelopeDir,
    grantRoot,
    objectsDir,
    manifestPath,
    statIndexPath,
  };
}

/**
 * Early-stopping async entry counter for `storageMode: 'auto'`: stops immediately upon reaching
 * `threshold + 1` non-`.git` regular files/symlinks (`< 0.3 ms` even on 20,000+ file repositories).
 */
async function exceedsEntryThresholdAsync(rootDir: string, threshold: number): Promise<boolean> {
  const rootSt = await fs.promises.lstat(rootDir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error(`Shared folder path must be a non-symlink directory: ${rootDir}`);
  }
  let count = 0;
  let ops = 0;

  const walk = async (absDir: string, depth: number): Promise<boolean> => {
    if (depth > 128) return false;
    const dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    for (const d of dirents) {
      if (isProtectedGitSegment(d.name)) continue;
      ops += 1;
      if (ops % 128 === 0) {
        await yieldEventLoop();
      }
      if (d.isSymbolicLink() || d.isFile()) {
        count += 1;
        if (count > threshold) return true;
      } else if (d.isDirectory()) {
        if (await walk(path.join(absDir, d.name), depth + 1)) return true;
      } else {
        // Fallback for filesystems returning DT_UNKNOWN
        try {
          const st = await fs.promises.lstat(path.join(absDir, d.name));
          if (st.isSymbolicLink() || st.isFile()) {
            count += 1;
            if (count > threshold) return true;
          } else if (st.isDirectory()) {
            if (await walk(path.join(absDir, d.name), depth + 1)) return true;
          }
        } catch {}
      }
    }
    return false;
  };

  return await walk(rootDir, 0);
}

/** Returns true if `snapshotPath` points to a CAS-backed snapshot (`manifest.nul` + `_objects/`). */
export function isCasSnapshotPath(snapshotPath: string): boolean {
  return inspectSnapshotLayout(snapshotPath).isCas;
}

function resolveVerifiedCasBlobPath(objectsDir: string, sha256: string): string | null {
  if (!SHA256_HEX_RE.test(sha256)) return null;
  try {
    const objSt = fs.lstatSync(objectsDir);
    if (objSt.isSymbolicLink() || !objSt.isDirectory()) return null;
    const prefixDir = path.join(objectsDir, sha256.slice(0, 2));
    const preSt = fs.lstatSync(prefixDir);
    if (preSt.isSymbolicLink() || !preSt.isDirectory()) return null;
    const blobPath = path.join(prefixDir, sha256);
    const blobSt = fs.lstatSync(blobPath);
    if (blobSt.isSymbolicLink() || !blobSt.isFile()) return null;
    return blobPath;
  } catch {
    return null;
  }
}

/**
 * Safely resolves a relative file path inside EITHER a materialized `data/` snapshot OR a CAS
 * `manifest.nul` + `_objects/<aa>/<sha256>` snapshot, enforcing strict path-traversal and
 * non-symlink (`lstatSync` / `O_NOFOLLOW`) verification along every component.
 */
export function resolveSnapshotFile(snapshotPath: string, relPath: string): ResolvedSnapshotFile {
  const segs = normalizeSafeRelPath(relPath);
  if (!segs) return { kind: 'missing' };

  let rootSt: fs.Stats;
  try {
    rootSt = fs.lstatSync(snapshotPath);
  } catch {
    return { kind: 'missing' };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { kind: 'missing' };
  }

  const normalizedRel = segs.join('/');
  const layout = inspectSnapshotLayout(snapshotPath);

  if (layout.isCas && layout.manifestPath) {
    const manifest = loadManifestCached(layout.manifestPath);
    if (!manifest) return { kind: 'missing' };
    const entry = manifest.entries.get(normalizedRel);
    if (!entry) {
      // Check if `normalizedRel` is an ancestor directory in the manifest
      const prefix = `${normalizedRel}/`;
      for (const key of manifest.entries.keys()) {
        if (key.startsWith(prefix)) {
          return { kind: 'directory' };
        }
      }
      return { kind: 'missing' };
    }
    if (entry.kind === 'symlink') {
      return { kind: 'symlink', linkTarget: entry.linkTarget };
    }
    const blobPath = resolveVerifiedCasBlobPath(layout.objectsDir, entry.sha256);
    if (!blobPath) return { kind: 'missing' };
    return {
      kind: 'file',
      absPath: blobPath,
      size: entry.size,
      mode: entry.mode,
      sha256: entry.sha256,
    };
  }

  // Materialized `data/` snapshot: walk every segment ensuring zero symlinks
  let cur = path.resolve(snapshotPath);
  for (let i = 0; i < segs.length - 1; i += 1) {
    cur = path.join(cur, segs[i]!);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return { kind: 'symlink', linkTarget: fs.readlinkSync(cur) };
      if (!st.isDirectory()) return { kind: 'missing' };
    } catch {
      return { kind: 'missing' };
    }
  }
  const leaf = path.join(cur, segs[segs.length - 1]!);
  try {
    const st = fs.lstatSync(leaf);
    if (st.isSymbolicLink()) {
      return { kind: 'symlink', linkTarget: fs.readlinkSync(leaf) };
    }
    if (st.isDirectory()) {
      return { kind: 'directory' };
    }
    if (st.isFile()) {
      return {
        kind: 'file',
        absPath: leaf,
        size: st.size,
        mode: st.mode & 0o777,
      };
    }
    return { kind: 'missing' };
  } catch {
    return { kind: 'missing' };
  }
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

interface TreeEntryInfo {
  kind: 'file' | 'symlink';
  size: number;
  linkTarget?: string;
  absPath: string;
  mode: number;
  sha256?: string;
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

async function containsProtectedGitSubtreeAsync(absDir: string): Promise<boolean> {
  const st = await fs.promises.lstat(absDir);
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  const entries = await fs.promises.readdir(absDir, { withFileTypes: true });
  for (const d of entries) {
    if (isProtectedGitSegment(d.name)) return true;
    const child = path.join(absDir, d.name);
    if (d.isDirectory()) {
      if (await containsProtectedGitSubtreeAsync(child)) return true;
    } else if (!d.isFile() && !d.isSymbolicLink()) {
      const childSt = await fs.promises.lstat(child);
      if (!childSt.isSymbolicLink() && childSt.isDirectory()) {
        if (await containsProtectedGitSubtreeAsync(child)) return true;
      }
    }
  }
  return false;
}

function hashFileSha256(filePath: string): string {
  return hashRegularFileFastSync(filePath).sha256;
}

async function writePrivateAtomicFileAsync(filePath: string, content: string): Promise<void> {
  const parent = path.dirname(filePath);
  const tmpPath = path.join(
    parent,
    `.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(tmpPath, flags, 0o600);
    await fh.writeFile(content, 'utf8');
    if (typeof process.getuid === 'function') {
      await fh.chmod(0o600);
    }
    await fh.sync();
    await fh.close();
    fh = null;
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    if (fh) {
      try {
        await fh.close();
      } catch {}
    }
    try {
      await fs.promises.unlink(tmpPath);
    } catch {}
    throw err;
  }
}

async function writePrivateMetaJsonAsync(
  metaPath: string,
  meta: FolderSnapshotMeta,
): Promise<void> {
  await writePrivateAtomicFileAsync(metaPath, JSON.stringify(meta, null, 2) + '\n');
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
      } catch {}
    }
  }
}

async function readPrivateMetaJsonAsync(metaPath: string): Promise<FolderSnapshotMeta | null> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(
      metaPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    const st = await fh.stat();
    if (!st.isFile() || st.size > 64 * 1024) return null;
    const raw = await fh.readFile('utf8');
    const parsed = JSON.parse(raw) as Partial<FolderSnapshotMeta>;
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
    if (fh) {
      try {
        await fh.close();
      } catch {}
    }
  }
}

async function removeEmptyNonGitDirsAsync(
  rootDir: string,
  snapshotDir: string,
  casDirSet: Set<string> | null,
): Promise<void> {
  let ops = 0;
  const walk = async (absDir: string, relPrefix: string): Promise<boolean> => {
    const dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    let hasRemaining = false;
    for (const d of dirents) {
      const name = d.name;
      if (isProtectedGitSegment(name)) {
        hasRemaining = true;
        continue;
      }
      ops += 1;
      if (ops % 64 === 0) {
        await yieldEventLoop();
      }
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      let isRealDir = d.isDirectory();
      if (!isRealDir && !d.isFile() && !d.isSymbolicLink()) {
        const st = await fs.promises.lstat(absChild);
        isRealDir = !st.isSymbolicLink() && st.isDirectory();
      }
      if (isRealDir) {
        const childHasContent = await walk(absChild, relChild);
        let existedInSnapAsDir = false;
        if (casDirSet !== null) {
          existedInSnapAsDir = casDirSet.has(relChild);
        } else {
          const snapSibling = path.join(snapshotDir, relChild);
          try {
            const snapSt = await fs.promises.lstat(snapSibling);
            existedInSnapAsDir = !snapSt.isSymbolicLink() && snapSt.isDirectory();
          } catch {
            existedInSnapAsDir = false;
          }
        }
        if (!childHasContent && !existedInSnapAsDir) {
          await fs.promises.rmdir(absChild);
        } else {
          hasRemaining = true;
        }
      } else {
        hasRemaining = true;
      }
    }
    return hasRemaining;
  };
  await walk(rootDir, '');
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

async function hasSymlinkParentInsideRootAsync(
  rootDir: string,
  relSegs: readonly string[],
): Promise<boolean> {
  let cur = rootDir;
  for (let i = 0; i < relSegs.length - 1; i += 1) {
    cur = path.join(cur, relSegs[i]!);
    try {
      const st = await fs.promises.lstat(cur);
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
  readonly casDirSet: Set<string> | null;
}

async function captureBaselineFingerprintAsync(absPath: string): Promise<PlannedEntryFingerprint> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { kind: 'absent' };
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    return { kind: 'symlink', linkTarget: await fs.promises.readlink(absPath) };
  }
  if (st.isFile()) {
    const hashed = await hashRegularFileFastAsync(absPath);
    return { kind: 'file', size: st.size, sha256: hashed.sha256 };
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

async function resolveVerifiedCasBlobPathAsync(
  objectsDir: string,
  sha256: string,
): Promise<string | null> {
  if (!SHA256_HEX_RE.test(sha256)) return null;
  try {
    const objSt = await fs.promises.lstat(objectsDir);
    if (objSt.isSymbolicLink() || !objSt.isDirectory()) return null;
    const prefixDir = path.join(objectsDir, sha256.slice(0, 2));
    const preSt = await fs.promises.lstat(prefixDir);
    if (preSt.isSymbolicLink() || !preSt.isDirectory()) return null;
    const blobPath = path.join(prefixDir, sha256);
    const blobSt = await fs.promises.lstat(blobPath);
    if (blobSt.isSymbolicLink() || !blobSt.isFile()) return null;
    return blobPath;
  } catch {
    return null;
  }
}

async function resolveMaterializedEntryAsync(
  expectedDataDir: string,
  segs: readonly string[],
): Promise<TreeEntryInfo | null> {
  let cur = path.resolve(expectedDataDir);
  for (let i = 0; i < segs.length - 1; i += 1) {
    cur = path.join(cur, segs[i]!);
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  const leaf = path.join(cur, segs[segs.length - 1]!);
  try {
    const st = await fs.promises.lstat(leaf);
    if (st.isSymbolicLink()) {
      return {
        kind: 'symlink',
        size: 0,
        linkTarget: await fs.promises.readlink(leaf),
        absPath: leaf,
        mode: st.mode & 0o777,
      };
    }
    if (st.isFile()) {
      return {
        kind: 'file',
        size: st.size,
        absPath: leaf,
        mode: st.mode & 0o777,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function assertSymlinkTargetInsideRoot(rootDir: string, dstLinkAbs: string, linkTarget: string): void {
  if (path.isAbsolute(linkTarget) || linkTarget.includes('\0')) {
    throw Object.assign(
      new Error(`Refusing symlink escape target "${linkTarget}" outside draft root`),
      { code: 'DRAFT_SYMLINK_ESCAPE' },
    );
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(path.dirname(dstLinkAbs), linkTarget);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw Object.assign(
      new Error(`Refusing symlink escape target "${linkTarget}" outside draft root`),
      { code: 'DRAFT_SYMLINK_ESCAPE' },
    );
  }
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
  /** File-count threshold above which `'auto'` switches from materialized `data/` to incremental CAS (`default 128`). */
  casThreshold?: number;
  /** Default storage strategy for `createSnapshot` (`default 'auto'`). */
  defaultStorageMode?: SnapshotStorageMode;
  /** Grace period in ms before GC unlinks unreferenced `_objects/` blobs (`default 30_000`). */
  gcGraceMs?: number;
}

export interface CreateSnapshotOptions {
  protectedSnapshotIds?: string[];
  storageMode?: SnapshotStorageMode;
  /** Optional hook invoked immediately after materialized CoW clone and before stat-index sealing (tests). */
  afterCloneBeforeIndexHook?: () => Promise<void> | void;
}

export interface PreviewDiffOptions {
  mode?: PreviewDiffMode;
}

export interface RestoreSnapshotOptions {
  protectedSnapshotIds?: string[];
  /** Optional pre-pinned undo snapshot already captured & journaled by `WorkspaceCoordinator`. */
  prePinnedUndoSnapshot?: FolderSnapshotMeta;
  /**
   * Optional compensation guard (Codex Appendix B): before mutating disk, verify the live folder
   * still matches `expectedCurrentSnapshotId` (`strict_hash`); if external writes (`A3`) occurred,
   * fail-closed with `RestoreError('COMPENSATION_DRIFT_CONFLICT', ..., { hasMutatedDisk: false })`.
   */
  expectedCurrentSnapshotId?: string;
  /** Optional hook invoked after building the immutable plan & undo snapshot, right before mutating disk (for tests). */
  beforeMutateHook?: () => Promise<void> | void;
  /** Optional hook invoked after disk mutations finish and right before terminal `strict_hash` verification (for tests). */
  afterMutateBeforeVerifyHook?: () => Promise<void> | void;
}

export interface RestoreSnapshotResult {
  diff: FolderDiffSummary;
  undoSnapshot: FolderSnapshotMeta;
  restoredFrom: FolderSnapshotMeta;
  verified: boolean;
  verifiedDiff: FolderDiffSummary;
}

/**
 * Stage 5A Turbo Core APFS `clonefile` Time Machine for authorized `rw` shared host folders:
 * - **Hybrid CoW storage**: small folders (`<= 128` files) materialize `data/` + `stat-index.nul`;
 *   medium/large folders (`> 128` files) seal incrementally via native `--cas-seal` into
 *   `_objects/<aa>/<sha256>` + `manifest.nul` (zero `.git` copying, O(changed files) per snapshot).
 * - **Non-blocking native `--daemon` diffing**: `previewDiffAsync` & `diffPathsAsync` run in C
 *   outside Electron's main thread (0 ms UI stutter) with fast pure-Node.js fallback.
 * - **Two-phase `_retiring/` async GC**: `pruneSnapshots` atomically renames retired envelopes in
 *   ~0.05 ms and deletes them + unreferenced `_objects/` blobs asynchronously with 30s grace period.
 * - **P0-3 + Codex Appendix B Consistency**: immutable restore plan, `.git` / `.GIT` subtree conflict
 *   rejection, live SHA-256 drift detection (`RESTORE_DRIFT_CONFLICT`), compensation drift protection
 *   (`COMPENSATION_DRIFT_CONFLICT`), batch CoW clone restore, and terminal `strict_hash` verification.
 */
export class ApfsFolderTimeMachine {
  private readonly snapshotsDir: string;
  private readonly cloneBinaryPath: string;
  private readonly maxSnapshotsPerGrant: number;
  private readonly homeDir: string;
  private readonly casThreshold: number;
  private readonly defaultStorageMode: SnapshotStorageMode;
  private readonly gcGraceMs: number;
  private readonly fastFs: FastFsClient;

  private readonly pendingGcGrants = new Set<string>();
  /** Stage 5B P0-2: tracks in-flight snapshot seals per grant so background GC never deletes blobs mid-seal. */
  private readonly activeSealsByGrant = new Map<string, number>();
  private gcTimer: ReturnType<typeof setTimeout> | null = null;
  private gcChain: Promise<void> = Promise.resolve();
  private disposed = false;

  private beginActiveSeal(grantId: string): void {
    this.activeSealsByGrant.set(grantId, (this.activeSealsByGrant.get(grantId) ?? 0) + 1);
  }

  private endActiveSeal(grantId: string): void {
    const next = (this.activeSealsByGrant.get(grantId) ?? 1) - 1;
    if (next <= 0) {
      this.activeSealsByGrant.delete(grantId);
    } else {
      this.activeSealsByGrant.set(grantId, next);
    }
  }

  private hasActiveSeal(grantId: string): boolean {
    return (this.activeSealsByGrant.get(grantId) ?? 0) > 0;
  }

  constructor(opts: ApfsFolderTimeMachineOptions = {}) {
    this.snapshotsDir = path.resolve(opts.snapshotsDir ?? DEFAULT_SNAPSHOTS_DIR);
    this.cloneBinaryPath = path.resolve(opts.cloneBinaryPath ?? defaultCloneBinaryPath());
    this.maxSnapshotsPerGrant = Math.max(
      1,
      Math.floor(opts.maxSnapshotsPerGrant ?? DEFAULT_MAX_SNAPSHOTS_PER_GRANT),
    );
    this.homeDir = opts.homeDir ?? os.homedir();
    this.casThreshold = Math.max(
      0,
      Math.floor(opts.casThreshold ?? DEFAULT_CAS_MANIFEST_THRESHOLD),
    );
    this.defaultStorageMode = opts.defaultStorageMode ?? 'auto';
    this.gcGraceMs = Math.max(0, Math.floor(opts.gcGraceMs ?? DEFAULT_GC_GRACE_MS));
    this.fastFs = new FastFsClient({ binaryPath: this.cloneBinaryPath });
  }

  /** Cleanly stops background GC timers and tears down the persistent native `--daemon` process. */
  dispose(): void {
    this.disposed = true;
    if (this.gcTimer !== null) {
      clearTimeout(this.gcTimer);
      this.gcTimer = null;
    }
    this.fastFs.dispose();
  }

  /**
   * Awaits completion of all pending `_retiring/` deletions and `_objects/` reachability GC sweeps.
   * Pass `{ ignoreGracePeriod: true }` in unit tests to verify immediate orphan blob reclamation.
   */
  async flushPendingGc(opts?: { ignoreGracePeriod?: boolean }): Promise<void> {
    if (this.gcTimer !== null) {
      clearTimeout(this.gcTimer);
      this.gcTimer = null;
    }
    const grantsToSweep = new Set<string>(this.pendingGcGrants);
    this.pendingGcGrants.clear();

    // Also pick up any `_retiring` directories left on disk (e.g. from prior session)
    try {
      const topEntries = await fs.promises.readdir(this.snapshotsDir);
      for (const name of topEntries) {
        if (SAFE_ID_RE.test(name) && !name.startsWith('_')) {
          grantsToSweep.add(name);
        }
      }
    } catch {}

    const run = this.gcChain.then(async () => {
      for (const grantId of grantsToSweep) {
        await this.runGrantGcAsync(grantId, opts?.ignoreGracePeriod === true);
      }
    });
    this.gcChain = run.catch(() => {});
    await run;
  }

  private scheduleBackgroundGc(grantId: string): void {
    if (this.disposed) return;
    this.pendingGcGrants.add(grantId);
    if (this.gcTimer !== null) return;
    const timer = setTimeout(() => {
      this.gcTimer = null;
      if (this.disposed) return;
      const batch = [...this.pendingGcGrants];
      this.pendingGcGrants.clear();
      const run = this.gcChain.then(async () => {
        for (const gid of batch) {
          if (this.disposed) return;
          await this.runGrantGcAsync(gid, false);
        }
      });
      this.gcChain = run.catch(() => {});
    }, 25);
    timer.unref?.();
    this.gcTimer = timer;
  }

  private async runGrantGcAsync(grantId: string, ignoreGracePeriod: boolean): Promise<void> {
    const grantRoot = path.join(this.snapshotsDir, grantId);

    // 1. Delete all retired snapshot envelopes inside `_retiring/` asynchronously
    const retiringDir = path.join(grantRoot, '_retiring');
    try {
      const st = await fs.promises.lstat(retiringDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const items = await fs.promises.readdir(retiringDir);
        for (const name of items) {
          const retiredPath = path.join(retiringDir, name);
          try {
            await fs.promises.rm(retiredPath, { recursive: true, force: true });
          } catch {}
        }
      }
    } catch {}

    // 2. Reachability-closure GC on `_objects/<aa>/<sha256>` with fail-closed manifest safety (Stage 5B P0-2)
    const objectsDir = path.join(grantRoot, '_objects');
    try {
      const objSt = await fs.promises.lstat(objectsDir);
      if (objSt.isSymbolicLink() || !objSt.isDirectory()) return;
    } catch {
      return;
    }

    // Abort `_objects/` deletion immediately if ANY seal is active for this grant
    if (this.hasActiveSeal(grantId)) {
      return;
    }

    // Collect every sha256 referenced by ANY surviving live snapshot manifest under `grantRoot`
    const reachable = new Set<string>();
    let liveDirNames: string[] = [];
    try {
      liveDirNames = await fs.promises.readdir(grantRoot);
    } catch {
      return;
    }

    const initialLiveSnapDirs = new Set<string>();
    for (const dirName of liveDirNames) {
      if (dirName.startsWith('_')) continue;
      const envDir = path.join(grantRoot, dirName);
      let envSt: fs.Stats;
      try {
        envSt = await fs.promises.lstat(envDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          continue; // Concurrently retired into `_retiring/`
        }
        // Fail-closed: cannot inspect surviving entry -> abort ALL `_objects/` deletion for this grant!
        return;
      }
      if (envSt.isSymbolicLink() || !envSt.isDirectory()) {
        continue;
      }
      initialLiveSnapDirs.add(dirName);

      const manifestPath = path.join(envDir, 'manifest.nul');
      const markerPath = path.join(envDir, 'data', CAS_MANIFEST_MARKER_FILENAME);
      const metaPath = path.join(envDir, 'meta.json');

      // Determine whether `manifest.nul` is REQUIRED for this surviving snapshot envelope:
      // true if `manifest.nul` exists (or lstat fails non-ENOENT), OR CAS marker exists (or lstat fails non-ENOENT),
      // OR `meta.json` cannot be read/parsed (e.g. in-flight or partially written envelope).
      let manifestRequired = false;
      try {
        await fs.promises.lstat(manifestPath);
        manifestRequired = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          return; // Fail-closed on EIO / EACCES inspecting manifest.nul
        }
      }
      if (!manifestRequired) {
        try {
          await fs.promises.lstat(markerPath);
          manifestRequired = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            return; // Fail-closed on EIO / EACCES inspecting CAS marker
          }
        }
      }
      if (!manifestRequired) {
        const meta = await readPrivateMetaJsonAsync(metaPath);
        if (!meta) {
          manifestRequired = true;
        }
      }

      const manifestExtract = await extractManifestSha256SetStrictAsync(manifestPath, reachable);
      if (manifestRequired && manifestExtract.status !== 'ok') {
        // P0-2 fail-closed: required CAS manifest missing/unreadable/EIO/corrupt -> abort ALL `_objects/` deletion!
        return;
      }
      if (manifestExtract.status === 'error') {
        // Even on non-CAS envelope, any I/O or parse error opening manifest.nul aborts GC safely
        return;
      }

      const statIndexPath = path.join(envDir, 'stat-index.nul');
      const statExtract = await extractManifestSha256SetStrictAsync(statIndexPath, reachable);
      if (statExtract.status === 'error') {
        return;
      }
    }

    // Re-verify right before unlinking: no active seal started AND no new snapshot directory appeared during scan!
    if (this.hasActiveSeal(grantId)) {
      return;
    }
    try {
      const currentDirNames = await fs.promises.readdir(grantRoot);
      for (const dirName of currentDirNames) {
        if (dirName.startsWith('_')) continue;
        if (!initialLiveSnapDirs.has(dirName)) {
          return; // A new snapshot envelope appeared mid-GC -> abort `_objects/` deletion safely!
        }
      }
    } catch {
      return;
    }

    const cutoffMs = ignoreGracePeriod ? Number.POSITIVE_INFINITY : Date.now() - this.gcGraceMs;
    let prefixDirs: string[] = [];
    try {
      prefixDirs = await fs.promises.readdir(objectsDir);
    } catch {
      return;
    }

    let scannedBlobs = 0;
    for (const prefix of prefixDirs) {
      if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
      if (this.hasActiveSeal(grantId)) return;
      const prefixPath = path.join(objectsDir, prefix);
      let blobs: string[] = [];
      try {
        const pSt = await fs.promises.lstat(prefixPath);
        if (pSt.isSymbolicLink() || !pSt.isDirectory()) continue;
        blobs = await fs.promises.readdir(prefixPath);
      } catch {
        continue;
      }

      let remaining = 0;
      for (const blobName of blobs) {
        scannedBlobs += 1;
        if (scannedBlobs % 500 === 0) {
          await yieldEventLoop();
          if (this.hasActiveSeal(grantId)) return;
        }
        const blobPath = path.join(prefixPath, blobName);
        if (blobName.startsWith('.blob.') && blobName.endsWith('.tmp')) {
          try {
            const bSt = await fs.promises.lstat(blobPath);
            if (bSt.mtimeMs < cutoffMs) {
              if (this.hasActiveSeal(grantId)) return;
              await fs.promises.unlink(blobPath);
              continue;
            }
          } catch {}
          remaining += 1;
          continue;
        }
        if (!SHA256_HEX_RE.test(blobName)) {
          remaining += 1;
          continue;
        }
        if (reachable.has(blobName)) {
          remaining += 1;
          continue;
        }
        try {
          const bSt = await fs.promises.lstat(blobPath);
          if (!bSt.isSymbolicLink() && bSt.isFile() && bSt.mtimeMs < cutoffMs) {
            if (this.hasActiveSeal(grantId)) return;
            await fs.promises.unlink(blobPath);
          } else {
            remaining += 1;
          }
        } catch {}
      }

      if (remaining === 0) {
        try {
          await fs.promises.rmdir(prefixPath);
        } catch {}
      }
    }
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
    if (this.fastFs.hasBinary()) {
      try {
        await execFilePromise(this.cloneBinaryPath, [srcDir, dstDir]);
        return 'apfs_clonefile';
      } catch {
        try {
          fs.rmSync(dstDir, { recursive: true, force: true });
        } catch {}
      }
    }
    copyDirectoryTreeSafe(srcDir, dstDir);
    return 'copy_fallback';
  }

  private async findLatestManifestInfoForGrantAsync(
    grantId: string,
  ): Promise<{ path: string; isCas: boolean } | null> {
    const grantRoot = path.join(this.snapshotsDir, grantId);
    let entries: string[];
    try {
      const st = await fs.promises.lstat(grantRoot);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      entries = await fs.promises.readdir(grantRoot);
    } catch {
      return null;
    }

    const metas: FolderSnapshotMeta[] = [];
    for (const dirName of entries) {
      if (dirName.startsWith('_') || !SAFE_ID_RE.test(dirName)) continue;
      const meta = await readPrivateMetaJsonAsync(path.join(grantRoot, dirName, 'meta.json'));
      if (meta && meta.grantId === grantId && meta.snapshotId === dirName) {
        metas.push(meta);
      }
    }
    metas.sort((a, b) => b.createdAt - a.createdAt);

    for (const snap of metas) {
      const envDir = path.dirname(snap.snapshotPath);
      const casManifest = path.join(envDir, 'manifest.nul');
      try {
        const st = await fs.promises.lstat(casManifest);
        if (!st.isSymbolicLink() && st.isFile()) {
          return { path: casManifest, isCas: true };
        }
      } catch {}
      const statIndex = path.join(envDir, 'stat-index.nul');
      try {
        const st = await fs.promises.lstat(statIndex);
        if (!st.isSymbolicLink() && st.isFile()) {
          return { path: statIndex, isCas: false };
        }
      } catch {}
    }
    return null;
  }

  /**
   * Stage 5B P1-3: Builds `stat-index.nul` using the immutable cloned `dataPath` as the SOLE
   * source of truth for `sha256`, `size`, `mode`, `fileCount`, and `totalBytes`.
   * Only attaches `liveDir`'s `(dev, ino, mtime, ctime)` acceleration tuple when the live file's
   * `size` AND content (`sha256`) strictly match `dataPath`; if the live file drifted between
   * `cloneOrCopyTree` and indexing (`draft A -> draft B`), records `dataPath`'s true `sha256`
   * with a zeroed stat tuple (`dev=0n, ino=0n, mtimeSec=0n, ctimeSec=0n`) so fast diffs always
   * detect `modified` immediately.
   */
  private async writeMaterializedStatIndex(
    liveDir: string,
    dataPath: string,
    statIndexPath: string,
  ): Promise<{ fileCount: number; totalBytes: number }> {
    const snapScan = await this.fastFs.scanAsync(dataPath);
    const liveScan = await this.fastFs.scanAsync(liveDir);
    const manifestEntries = new Map<string, ManifestEntry>();

    interface SnapFileJob {
      relPath: string;
      snapAbs: string;
      snapEntry: Extract<ManifestEntry, { kind: 'file' }>;
    }
    const snapFileJobs: SnapFileJob[] = [];

    for (const [relPath, entry] of snapScan.entries.entries()) {
      if (entry.kind === 'symlink') {
        manifestEntries.set(relPath, entry);
        continue;
      }
      const placeholder: Extract<ManifestEntry, { kind: 'file' }> = {
        kind: 'file',
        relPath,
        dev: 0n,
        ino: 0n,
        size: entry.size,
        mode: entry.mode,
        mtimeSec: 0n,
        mtimeNsec: 0n,
        ctimeSec: 0n,
        ctimeNsec: 0n,
        sha256: '',
      };
      manifestEntries.set(relPath, placeholder);
      snapFileJobs.push({
        relPath,
        snapAbs: path.join(dataPath, ...relPath.split('/')),
        snapEntry: placeholder,
      });
    }

    // 1. Hash every immutable regular file inside `dataPath` (sole source of truth!)
    if (snapFileJobs.length > 0) {
      const snapHashed = await this.fastFs.hashBatchAsync(snapFileJobs.map((j) => j.snapAbs));
      for (let i = 0; i < snapFileJobs.length; i += 1) {
        const h = snapHashed[i];
        const job = snapFileJobs[i]!;
        if (h && h.ok) {
          job.snapEntry.sha256 = h.sha256;
          job.snapEntry.size = h.size;
        } else {
          const fallback = await hashRegularFileFastAsync(job.snapAbs);
          job.snapEntry.sha256 = fallback.sha256;
          job.snapEntry.size = fallback.size;
        }
      }

      // 2. Verify live counterparts of equal size; only copy live stat tuple when SHA-256 strictly matches `dataPath`!
      const liveCheckJobs: Array<{
        job: SnapFileJob;
        liveAbs: string;
        liveEntry: Extract<import('./fast-fs-client.js').ScanEntry, { kind: 'file' }>;
      }> = [];
      for (const job of snapFileJobs) {
        const liveEntry = liveScan.entries.get(job.relPath);
        if (liveEntry && liveEntry.kind === 'file' && liveEntry.size === job.snapEntry.size) {
          liveCheckJobs.push({
            job,
            liveAbs: path.join(liveDir, ...job.relPath.split('/')),
            liveEntry,
          });
        }
      }

      if (liveCheckJobs.length > 0) {
        const liveHashed = await this.fastFs.hashBatchAsync(liveCheckJobs.map((c) => c.liveAbs));
        for (let i = 0; i < liveCheckJobs.length; i += 1) {
          const lh = liveHashed[i];
          const check = liveCheckJobs[i]!;
          if (
            lh &&
            lh.ok &&
            lh.size === check.job.snapEntry.size &&
            lh.sha256 === check.job.snapEntry.sha256
          ) {
            check.job.snapEntry.dev = check.liveEntry.dev;
            check.job.snapEntry.ino = check.liveEntry.ino;
            check.job.snapEntry.mtimeSec = check.liveEntry.mtimeSec;
            check.job.snapEntry.mtimeNsec = check.liveEntry.mtimeNsec;
            check.job.snapEntry.ctimeSec = check.liveEntry.ctimeSec;
            check.job.snapEntry.ctimeNsec = check.liveEntry.ctimeNsec;
          }
          // Otherwise leave `(dev=0n, ino=0n, mtimeSec=0n, ctimeSec=0n)` zeroed so fast diff detects drift!
        }
      }
    }

    await writeManifestV1AtomicAsync(statIndexPath, {
      snapStartSec: liveScan.nowSec,
      snapStartNsec: liveScan.nowNsec,
      entries: manifestEntries,
    });
    return { fileCount: snapScan.fileCount, totalBytes: snapScan.totalBytes };
  }

  async createSnapshot(
    grant: SharedFolderGrant,
    label?: string,
    opts?: CreateSnapshotOptions,
  ): Promise<FolderSnapshotMeta> {
    assertSafeId(grant.id, 'grantId');
    const canonicalHost = this.assertSafeHostDir(grant.hostPath);

    ensurePrivateUserDir(this.snapshotsDir);
    const grantRoot = ensurePrivateUserDir(path.join(this.snapshotsDir, grant.id));

    // Check prior manifest BEFORE mode selection: existing CAS grants skip pre-scan completely (0 extra tree walks!),
    // while new/materialized grants use an early-stopping threshold counter (< 0.3 ms even on 20k-file repos).
    const prevManifestInfo = await this.findLatestManifestInfoForGrantAsync(grant.id);
    const prevManifestPath = prevManifestInfo?.path ?? null;

    const requestedMode = opts?.storageMode ?? this.defaultStorageMode;
    let effectiveMode: 'materialized' | 'cas_manifest';
    if (requestedMode === 'materialized' || requestedMode === 'cas_manifest') {
      effectiveMode = requestedMode;
    } else if (prevManifestInfo?.isCas) {
      effectiveMode = 'cas_manifest';
    } else {
      effectiveMode = (await exceedsEntryThresholdAsync(canonicalHost, this.casThreshold))
        ? 'cas_manifest'
        : 'materialized';
    }

    const createdAt = Date.now();
    const snapshotId = `snap_${createdAt}_${crypto.randomBytes(4).toString('hex')}`;
    const snapEnvelope = ensurePrivateUserDir(path.join(grantRoot, snapshotId));
    const dataPath = path.join(snapEnvelope, 'data');

    let fileCount = 0;
    let totalBytes = 0;
    let method: 'apfs_clonefile' | 'copy_fallback' = 'copy_fallback';

    this.beginActiveSeal(grant.id);
    let meta: FolderSnapshotMeta;
    try {
      if (effectiveMode === 'cas_manifest') {
        const objectsDir = ensurePrivateUserDir(path.join(grantRoot, '_objects'));
        const manifestPath = path.join(snapEnvelope, 'manifest.nul');
        const sealed = await this.fastFs.casSealAsync(
          canonicalHost,
          objectsDir,
          prevManifestPath,
          manifestPath,
          { copyFallback: true },
        );
        fileCount = sealed.fileCount;
        totalBytes = sealed.totalBytes;
        method = sealed.method;

        // Create empty non-symlink `data/` dir with atomic durable marker so `lstatSync(snapshotPath).isDirectory()` holds
        ensurePrivateUserDir(dataPath);
        const markerPath = path.join(dataPath, CAS_MANIFEST_MARKER_FILENAME);
        await writePrivateAtomicFileAsync(markerPath, `V1\n${snapshotId}\n`);
      } else {
        method = await this.cloneOrCopyTree(canonicalHost, dataPath);
        if (opts?.afterCloneBeforeIndexHook) {
          await opts.afterCloneBeforeIndexHook();
        }
        const statIndexPath = path.join(snapEnvelope, 'stat-index.nul');
        const indexed = await this.writeMaterializedStatIndex(
          canonicalHost,
          dataPath,
          statIndexPath,
        );
        fileCount = indexed.fileCount;
        totalBytes = indexed.totalBytes;
      }

      meta = {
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
      await writePrivateMetaJsonAsync(path.join(snapEnvelope, 'meta.json'), meta);
    } finally {
      this.endActiveSeal(grant.id);
    }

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
      if (dirName.startsWith('_') || !SAFE_ID_RE.test(dirName)) continue;
      const meta = readPrivateMetaJson(path.join(grantRoot, dirName, 'meta.json'));
      if (meta && meta.grantId === grantId && meta.snapshotId === dirName) {
        metas.push(meta);
      }
    }
    metas.sort((a, b) => b.createdAt - a.createdAt);
    return metas;
  }

  /**
   * Two-phase snapshot pruning:
   * 1. Atomically renames pruned snapshot envelopes into `_retiring/` (~0.05 ms, immediately invisible).
   * 2. Schedules background async deletion + `_objects/` reachability GC (zero main-thread `rmSync` stall).
   */
  pruneSnapshots(
    grantId: string,
    keepCount: number = this.maxSnapshotsPerGrant,
    protectedSnapshotIds: readonly string[] = [],
  ): number {
    const all = this.listSnapshots(grantId);
    const protectedSet = new Set(protectedSnapshotIds);
    const keep = Math.max(1, keepCount);
    const grantRoot = path.join(this.snapshotsDir, grantId);
    let retiringDir: string | null = null;
    let removed = 0;

    for (let i = keep; i < all.length; i += 1) {
      const snap = all[i]!;
      if (protectedSet.has(snap.snapshotId)) continue;
      const envelope = path.join(grantRoot, snap.snapshotId);
      try {
        if (!retiringDir) {
          retiringDir = ensurePrivateUserDir(path.join(grantRoot, '_retiring'));
        }
        const retiredTarget = path.join(
          retiringDir,
          `${snap.snapshotId}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        );
        fs.renameSync(envelope, retiredTarget);
        removed += 1;
      } catch {
        // Fallback if rename failed (e.g. already gone)
      }
    }

    if (removed > 0) {
      this.scheduleBackgroundGc(grantId);
    }
    return removed;
  }

  /**
   * Synchronous exact diff between `snapshotPath` (materialized OR CAS) and `hostPath`,
   * skipping `.git/` case-insensitively (`skippedGit: true`).
   * Routes through native `batonpass-clone --diff-manifest` / `--diff` when available, with fast Node fallback.
   */
  previewDiff(
    hostPath: string,
    snapshotPath: string,
    opts?: PreviewDiffOptions,
  ): FolderDiffSummary {
    const curStat = fs.lstatSync(hostPath);
    if (curStat.isSymbolicLink() || !curStat.isDirectory()) {
      throw new Error(`Current host path must be a non-symlink directory: ${hostPath}`);
    }
    const snapStat = fs.lstatSync(snapshotPath);
    if (snapStat.isSymbolicLink() || !snapStat.isDirectory()) {
      throw new Error(`Snapshot path must be a non-symlink directory: ${snapshotPath}`);
    }

    const strictHash = opts?.mode === 'strict_hash';
    const layout = inspectSnapshotLayout(snapshotPath);
    if (layout.isCas && layout.manifestPath) {
      return this.fastFs.diffManifestSync(hostPath, layout.manifestPath, layout.objectsDir, {
        strictHash,
      });
    }
    if (!strictHash && layout.statIndexPath) {
      return this.fastFs.diffManifestSync(hostPath, layout.statIndexPath, layout.objectsDir, {
        strictHash: false,
      });
    }
    return this.fastFs.diffSync(hostPath, snapshotPath, { strictHash });
  }

  /**
   * Non-blocking async diff via persistent `batonpass-clone --daemon` (or yielding Node fallback).
   * Designed for 0 ms Electron main-thread stutter on 4,096–20,000+ file repositories.
   */
  async previewDiffAsync(
    hostPath: string,
    snapshotPath: string,
    opts?: PreviewDiffOptions,
  ): Promise<FolderDiffSummary> {
    const curStat = await fs.promises.lstat(hostPath);
    if (curStat.isSymbolicLink() || !curStat.isDirectory()) {
      throw new Error(`Current host path must be a non-symlink directory: ${hostPath}`);
    }
    const snapStat = await fs.promises.lstat(snapshotPath);
    if (snapStat.isSymbolicLink() || !snapStat.isDirectory()) {
      throw new Error(`Snapshot path must be a non-symlink directory: ${snapshotPath}`);
    }

    const strictHash = opts?.mode === 'strict_hash';
    const layout = await inspectSnapshotLayoutAsync(snapshotPath);
    if (layout.isCas && layout.manifestPath) {
      return await this.fastFs.diffManifestAsync(hostPath, layout.manifestPath, layout.objectsDir, {
        strictHash,
      });
    }
    if (!strictHash && layout.statIndexPath) {
      return await this.fastFs.diffManifestAsync(hostPath, layout.statIndexPath, '-', {
        strictHash: false,
      });
    }
    return await this.fastFs.diffAsync(hostPath, snapshotPath, { strictHash });
  }

  /**
   * Tier-1 O(K log N) point-to-point diff for a small set of FSEvents-reported relative paths.
   * For manifest-backed snapshots (`manifest.nul` / `stat-index.nul`), routes directly through
   * the persistent native `--daemon` `DIFF_PATHS` command (0 disk manifest reads via C LRU cache,
   * 0 JS parsing, `< 1 ms` on 20k-file repos). Returns `requiresFullScan: true` if any path hits
   * a directory or symlink ancestor so the caller escalates seamlessly to `previewDiffAsync`.
   */
  async diffPathsAsync(
    hostPath: string,
    snapshotPath: string,
    relPaths: readonly string[],
  ): Promise<PathDiffPatch> {
    const uniqueNormalized = new Set<string>();
    for (const rawRel of relPaths) {
      const segs = normalizeSafeRelPath(rawRel);
      if (!segs) continue;
      if (segs.some((s) => isProtectedGitSegment(s))) continue;
      uniqueNormalized.add(segs.join('/'));
    }
    if (uniqueNormalized.size === 0) {
      return { added: [], modified: [], deleted: [], unchanged: [], requiresFullScan: false };
    }

    const layout = await inspectSnapshotLayoutAsync(snapshotPath);
    const manifestPath = layout.manifestPath ?? layout.statIndexPath;
    if (manifestPath) {
      return await this.fastFs.diffPathsManifestAsync(
        hostPath,
        manifestPath,
        layout.isCas ? layout.objectsDir : '-',
        [...uniqueNormalized],
      );
    }

    // Legacy materialized snapshot without `stat-index.nul`: async per-path comparison
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const unchanged: string[] = [];
    let requiresFullScan = false;

    for (const relPath of uniqueNormalized) {
      const segs = relPath.split('/');
      const liveAbs = path.join(hostPath, ...segs);

      if (await hasSymlinkParentInsideRootAsync(hostPath, segs)) {
        requiresFullScan = true;
        continue;
      }

      let liveKind: 'missing' | 'file' | 'symlink' | 'directory' = 'missing';
      let liveBigSt: fs.BigIntStats | null = null;
      let liveLinkTarget = '';
      try {
        liveBigSt = await fs.promises.lstat(liveAbs, { bigint: true });
        if (liveBigSt.isSymbolicLink()) {
          liveKind = 'symlink';
          liveLinkTarget = await fs.promises.readlink(liveAbs);
        } else if (liveBigSt.isDirectory()) {
          liveKind = 'directory';
        } else if (liveBigSt.isFile()) {
          liveKind = 'file';
        } else {
          liveKind = 'missing';
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          requiresFullScan = true;
          continue;
        }
        liveKind = 'missing';
      }

      const snapResolved = resolveSnapshotFile(snapshotPath, relPath);
      if (liveKind === 'directory' || snapResolved.kind === 'directory') {
        requiresFullScan = true;
        continue;
      }

      if (liveKind === 'missing' && snapResolved.kind === 'missing') {
        unchanged.push(relPath);
        continue;
      }
      if (liveKind !== 'missing' && snapResolved.kind === 'missing') {
        added.push(relPath);
        continue;
      }
      if (liveKind === 'missing' && snapResolved.kind !== 'missing') {
        deleted.push(relPath);
        continue;
      }

      if (liveKind !== snapResolved.kind) {
        modified.push(relPath);
        continue;
      }
      if (liveKind === 'symlink' && snapResolved.kind === 'symlink') {
        if (liveLinkTarget === snapResolved.linkTarget) unchanged.push(relPath);
        else modified.push(relPath);
        continue;
      }

      if (liveKind === 'file' && snapResolved.kind === 'file' && liveBigSt) {
        const liveSize = Number(liveBigSt.size);
        if (liveSize !== snapResolved.size) {
          modified.push(relPath);
          continue;
        }
        const liveHash = (await hashRegularFileFastAsync(liveAbs)).sha256;
        const snapHash =
          snapResolved.sha256 ?? (await hashRegularFileFastAsync(snapResolved.absPath)).sha256;
        if (liveHash === snapHash) unchanged.push(relPath);
        else modified.push(relPath);
      }
    }

    return { added, modified, deleted, unchanged, requiresFullScan };
  }

  private resolveVerifiedSnapshotDataDir(
    grantId: string,
    snapshotId: string,
  ): { meta: FolderSnapshotMeta; expectedDataDir: string } {
    assertSafeId(grantId, 'grantId');
    assertSafeId(snapshotId, 'snapshotId');
    const snapEnvelope = path.join(this.snapshotsDir, grantId, snapshotId);
    const meta = readPrivateMetaJson(path.join(snapEnvelope, 'meta.json'));
    if (!meta || meta.grantId !== grantId || meta.snapshotId !== snapshotId) {
      throw new Error(`Snapshot "${snapshotId}" not found for folder grant "${grantId}"`);
    }
    const expectedDataDir = path.join(snapEnvelope, 'data');
    if (path.resolve(meta.snapshotPath) !== path.resolve(expectedDataDir)) {
      throw new Error(`Snapshot metadata path mismatch for "${snapshotId}"`);
    }
    const snapDataStat = fs.lstatSync(expectedDataDir);
    if (snapDataStat.isSymbolicLink() || !snapDataStat.isDirectory()) {
      throw new Error(`Snapshot data directory is missing or unsafe: ${expectedDataDir}`);
    }
    return { meta, expectedDataDir };
  }

  /**
   * Stage 5B: Computes exact non-`.git` diff from `fromSnapshotId` (baseline) to `toSnapshotId` (target)
   * without touching the live host directory. When both snapshots have V1 manifests (`manifest.nul` /
   * `stat-index.nul`), compares SHA-256 digests directly in memory with zero file reads/hashing!
   */
  async diffSnapshotsAsync(
    grantId: string,
    fromSnapshotId: string,
    toSnapshotId: string,
  ): Promise<FolderDiffSummary> {
    const { expectedDataDir: fromDir } = this.resolveVerifiedSnapshotDataDir(grantId, fromSnapshotId);
    const { expectedDataDir: toDir } = this.resolveVerifiedSnapshotDataDir(grantId, toSnapshotId);
    if (fromSnapshotId === toSnapshotId) {
      return { added: [], modified: [], deleted: [], skippedGit: true };
    }

    const fromLayout = await inspectSnapshotLayoutAsync(fromDir);
    const toLayout = await inspectSnapshotLayoutAsync(toDir);
    const fromManifestPath = fromLayout.manifestPath ?? fromLayout.statIndexPath;
    const toManifestPath = toLayout.manifestPath ?? toLayout.statIndexPath;

    if (fromManifestPath && toManifestPath) {
      const [fromManifest, toManifest] = await Promise.all([
        readManifestV1FileAsync(fromManifestPath),
        readManifestV1FileAsync(toManifestPath),
      ]);
      if (fromManifest && toManifest) {
        const added: string[] = [];
        const modified: string[] = [];
        const deleted: string[] = [];
        let ops = 0;
        for (const [relPath, toEntry] of toManifest.entries.entries()) {
          ops += 1;
          if (ops % 1_000 === 0) await yieldEventLoop();
          if (pathHasProtectedGitSegment(relPath)) continue;
          const fromEntry = fromManifest.entries.get(relPath);
          if (!fromEntry) {
            added.push(relPath);
          } else if (fromEntry.kind !== toEntry.kind) {
            modified.push(relPath);
          } else if (fromEntry.kind === 'symlink' && toEntry.kind === 'symlink') {
            if (fromEntry.linkTarget !== toEntry.linkTarget) modified.push(relPath);
          } else if (fromEntry.kind === 'file' && toEntry.kind === 'file') {
            if (fromEntry.size !== toEntry.size || fromEntry.sha256 !== toEntry.sha256) {
              modified.push(relPath);
            }
          }
        }
        for (const relPath of fromManifest.entries.keys()) {
          ops += 1;
          if (ops % 1_000 === 0) await yieldEventLoop();
          if (pathHasProtectedGitSegment(relPath)) continue;
          if (!toManifest.entries.has(relPath)) {
            deleted.push(relPath);
          }
        }
        added.sort();
        modified.sort();
        deleted.sort();
        return { added, modified, deleted, skippedGit: true };
      }
    }

    // Fallback for legacy materialized snapshots without stat-index
    if (fromLayout.isCas && fromLayout.manifestPath && !toLayout.isCas) {
      return await this.fastFs.diffManifestAsync(toDir, fromLayout.manifestPath, fromLayout.objectsDir, {
        strictHash: true,
      });
    }
    if (!fromLayout.isCas && toLayout.isCas && toLayout.manifestPath) {
      const reversed = await this.fastFs.diffManifestAsync(
        fromDir,
        toLayout.manifestPath,
        toLayout.objectsDir,
        { strictHash: true },
      );
      return {
        added: reversed.deleted,
        modified: reversed.modified,
        deleted: reversed.added,
        skippedGit: true,
      };
    }
    return await this.fastFs.diffAsync(toDir, fromDir, { strictHash: true });
  }

  /**
   * Stage 5B: Materializes a verified snapshot (CAS or materialized) into a brand-new, isolated
   * private draft directory via APFS CoW (`cloneBatchAsync`, copy fallback on `EXDEV`), strictly
   * skipping `.git`/`.GIT` and refusing symlink targets escaping `targetDir`.
   * NEVER touches the live host folder or mutates snapshot blobs.
   */
  async materializeSnapshotToDraftDir(
    grantId: string,
    snapshotId: string,
    targetDir: string,
  ): Promise<{ fileCount: number; method: 'apfs_clonefile' | 'copy_fallback' }> {
    const { expectedDataDir } = this.resolveVerifiedSnapshotDataDir(grantId, snapshotId);
    const resolvedTarget = path.resolve(targetDir);
    const parentDir = path.dirname(resolvedTarget);

    // Ensure parent exists as a real non-symlink directory and targetDir does NOT already exist
    const parentSt = await fs.promises.lstat(parentDir);
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      throw new Error(`Draft parent directory is missing or unsafe: ${parentDir}`);
    }
    try {
      await fs.promises.lstat(resolvedTarget);
      throw new Error(`Refusing to overwrite existing draft directory: ${resolvedTarget}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    await fs.promises.mkdir(resolvedTarget, { mode: 0o700 });
    let usedApfsClone = false;
    let usedCopyFallback = false;
    let fileCount = 0;

    try {
      const layout = await inspectSnapshotLayoutAsync(expectedDataDir);
      interface DraftFileJob {
        srcAbs: string;
        dstAbs: string;
        mode: number;
      }
      const fileJobs: DraftFileJob[] = [];
      const symlinkJobs: Array<{ dstAbs: string; linkTarget: string }> = [];

      if (layout.isCas && layout.manifestPath) {
        const manifest = await readManifestV1FileAsync(layout.manifestPath);
        if (!manifest) {
          throw new Error(`Failed to read CAS snapshot manifest: ${layout.manifestPath}`);
        }
        let ops = 0;
        for (const [relPath, entry] of manifest.entries.entries()) {
          ops += 1;
          if (ops % 256 === 0) await yieldEventLoop();
          const segs = normalizeSafeRelPath(relPath);
          if (!segs) {
            throw new Error(`Unsafe relative path in snapshot manifest: "${relPath}"`);
          }
          if (segs.some((s) => isProtectedGitSegment(s))) continue;
          const dstAbs = path.join(resolvedTarget, ...segs);
          ensureRealDirsInsideRootStrict(resolvedTarget, segs.slice(0, -1), false);

          if (entry.kind === 'symlink') {
            assertSymlinkTargetInsideRoot(resolvedTarget, dstAbs, entry.linkTarget);
            symlinkJobs.push({ dstAbs, linkTarget: entry.linkTarget });
          } else {
            const blobPath = await resolveVerifiedCasBlobPathAsync(layout.objectsDir, entry.sha256);
            if (!blobPath) {
              throw new Error(`Missing or unsafe CAS object blob ${entry.sha256} for "${relPath}"`);
            }
            fileJobs.push({ srcAbs: blobPath, dstAbs, mode: entry.mode });
          }
        }
      } else {
        const snapScan = await this.fastFs.scanAsync(expectedDataDir);
        let ops = 0;
        for (const [relPath, entry] of snapScan.entries.entries()) {
          ops += 1;
          if (ops % 256 === 0) await yieldEventLoop();
          const segs = normalizeSafeRelPath(relPath);
          if (!segs) {
            throw new Error(`Unsafe relative path in snapshot tree: "${relPath}"`);
          }
          if (segs.some((s) => isProtectedGitSegment(s))) continue;
          const dstAbs = path.join(resolvedTarget, ...segs);
          ensureRealDirsInsideRootStrict(resolvedTarget, segs.slice(0, -1), false);

          if (entry.kind === 'symlink') {
            assertSymlinkTargetInsideRoot(resolvedTarget, dstAbs, entry.linkTarget);
            symlinkJobs.push({ dstAbs, linkTarget: entry.linkTarget });
          } else {
            const srcAbs = path.join(expectedDataDir, ...segs);
            fileJobs.push({ srcAbs, dstAbs, mode: entry.mode });
          }
        }
      }

      if (fileJobs.length > 0) {
        const cloneResults = await this.fastFs.cloneBatchAsync(
          fileJobs.map((j) => ({ src: j.srcAbs, dst: j.dstAbs })),
        );
        for (let i = 0; i < fileJobs.length; i += 1) {
          if (i > 0 && i % 256 === 0) await yieldEventLoop();
          const job = fileJobs[i]!;
          const res = cloneResults[i];
          if (res === 'OK') {
            usedApfsClone = true;
            if (typeof process.getuid === 'function') {
              await fs.promises.chmod(job.dstAbs, job.mode & 0o777);
            }
          } else {
            usedCopyFallback = true;
            try {
              await fs.promises.rm(job.dstAbs, { force: true });
            } catch {}
            copyFileNoFollowToExclusive(job.srcAbs, job.dstAbs, job.mode);
          }
          fileCount += 1;
        }
      }

      for (const sym of symlinkJobs) {
        await fs.promises.symlink(sym.linkTarget, sym.dstAbs);
        fileCount += 1;
      }

      const method: 'apfs_clonefile' | 'copy_fallback' =
        usedCopyFallback ? 'copy_fallback' : usedApfsClone ? 'apfs_clonefile' : 'copy_fallback';
      return { fileCount, method };
    } catch (err) {
      try {
        await fs.promises.rm(resolvedTarget, { recursive: true, force: true });
      } catch {}
      throw err;
    }
  }

  /**
   * Stage 5B P1-3: Non-blocking async restore plan builder using `previewDiffAsync(..., { mode: 'strict_hash' })`
   * and async baseline fingerprinting on ONLY the changed entries (eliminating the 1.36s event-loop stall on
   * large repositories while preserving 100% of P0-3 drift & `.git` subtree security invariants).
   */
  private async buildImmutableRestorePlanAsync(
    canonicalHost: string,
    expectedDataDir: string,
  ): Promise<ImmutableRestorePlan> {
    const rootStat = await fs.promises.lstat(canonicalHost);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new RestoreError(
        'RESTORE_IO_ERROR',
        `Current host path must be a non-symlink directory: ${canonicalHost}`,
        { hasMutatedDisk: false },
      );
    }

    const layout = await inspectSnapshotLayoutAsync(expectedDataDir);
    const diff = await this.previewDiffAsync(canonicalHost, expectedDataDir, {
      mode: 'strict_hash',
    });

    let casManifest: ManifestV1 | null = null;
    let casDirSet: Set<string> | null = null;
    if (layout.isCas && layout.manifestPath) {
      casManifest = await readManifestV1FileAsync(layout.manifestPath);
      if (!casManifest) {
        throw new RestoreError(
          'RESTORE_IO_ERROR',
          `Failed to load CAS snapshot manifest: ${layout.manifestPath}`,
          { hasMutatedDisk: false },
        );
      }
      casDirSet = new Set<string>();
      let keyOps = 0;
      for (const relPath of casManifest.entries.keys()) {
        keyOps += 1;
        if (keyOps % 1_000 === 0) await yieldEventLoop();
        if (pathHasProtectedGitSegment(relPath)) continue;
        const segs = relPath.split('/');
        for (let i = 1; i < segs.length; i += 1) {
          casDirSet.add(segs.slice(0, i).join('/'));
        }
      }
    }

    const plannedDeleteRelSet = new Set<string>();
    const deleteItems: PlannedDeleteItem[] = [];
    let ops = 0;

    for (const relPath of diff.added) {
      ops += 1;
      if (ops % 32 === 0) await yieldEventLoop();
      const segs = relPath.split('/');
      if (segs.includes('..') || pathHasProtectedGitSegment(relPath)) {
        throw new RestoreError(
          'PROTECTED_SUBTREE_CONFLICT',
          `Refusing unsafe or protected delete path: "${relPath}"`,
          { hasMutatedDisk: false, details: { relPath } },
        );
      }
      if (await hasSymlinkParentInsideRootAsync(canonicalHost, segs)) {
        throw new RestoreError(
          'RESTORE_IO_ERROR',
          `Refusing to delete "${relPath}" through a symlink parent directory`,
          { hasMutatedDisk: false, details: { relPath } },
        );
      }
      const absTarget = path.join(canonicalHost, ...segs);
      const fp = await captureBaselineFingerprintAsync(absTarget);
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
      ops += 1;
      if (ops % 32 === 0) await yieldEventLoop();
      const segs = relPath.split('/');
      if (segs.includes('..') || pathHasProtectedGitSegment(relPath)) {
        throw new RestoreError(
          'PROTECTED_SUBTREE_CONFLICT',
          `Refusing unsafe or protected restore path: "${relPath}"`,
          { hasMutatedDisk: false, details: { relPath } },
        );
      }

      let snapEntry: TreeEntryInfo | null = null;
      if (layout.isCas && casManifest) {
        const mEntry = casManifest.entries.get(relPath);
        if (mEntry) {
          if (mEntry.kind === 'symlink') {
            snapEntry = {
              kind: 'symlink',
              size: 0,
              linkTarget: mEntry.linkTarget,
              absPath: expectedDataDir,
              mode: mEntry.mode,
            };
          } else {
            const blobPath = await resolveVerifiedCasBlobPathAsync(layout.objectsDir, mEntry.sha256);
            if (!blobPath) {
              throw new RestoreError(
                'RESTORE_IO_ERROR',
                `Missing or unsafe CAS object blob ${mEntry.sha256} for "${relPath}"`,
                { hasMutatedDisk: false, details: { relPath, sha256: mEntry.sha256 } },
              );
            }
            snapEntry = {
              kind: 'file',
              size: mEntry.size,
              absPath: blobPath,
              mode: mEntry.mode,
              sha256: mEntry.sha256,
            };
          }
        }
      } else {
        snapEntry = await resolveMaterializedEntryAsync(expectedDataDir, segs);
      }

      if (!snapEntry) {
        throw new RestoreError(
          'RESTORE_IO_ERROR',
          `Snapshot entry missing for planned restore path "${relPath}"`,
          { hasMutatedDisk: false, details: { relPath } },
        );
      }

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
          ancSt = await fs.promises.lstat(curAbs);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
        if (!ancSt) {
          break;
        }
        if (ancSt.isSymbolicLink() || !ancSt.isDirectory()) {
          if (plannedDeleteRelSet.has(ancRel)) {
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
        baseline = await captureBaselineFingerprintAsync(absDst);
        if (baseline.kind === 'directory' && (await containsProtectedGitSubtreeAsync(absDst))) {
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
      casDirSet,
    });
  }

  /**
   * Restores a shared host folder back to `snapshotId` (supports BOTH materialized and CAS snapshots):
   * 1. Verifies `grant.hostPath` is still outside security redlines and not a symlink.
   * 2. If `opts.expectedCurrentSnapshotId` is provided (compensation guard), verifies live folder
   *    still matches `expectedCurrentSnapshotId` (`strict_hash`); throws `COMPENSATION_DRIFT_CONFLICT`
   *    before mutating disk if external edits (`A3`) exist.
   * 3. Builds an immutable restore plan BEFORE mutating disk (baseline SHA-256/type/size + `.git` check).
   * 4. Captures (or reuses pre-pinned) undo snapshot protecting `snapshotId` + active timeline checkpoints.
   * 5. Re-verifies root identity and every planned target before deleting/writing (`RESTORE_DRIFT_CONFLICT`).
   * 6. Stages regular file restores in batch via `FastFsClient.cloneBatchAsync` + atomic `renameSync`.
   * 7. Executes terminal `previewDiff(..., { mode: 'strict_hash' })` confirming 0 non-`.git` diff (`verified: true`).
   */
  async restoreSnapshot(
    grant: SharedFolderGrant,
    snapshotId: string,
    opts?: RestoreSnapshotOptions,
  ): Promise<RestoreSnapshotResult> {
    assertSafeId(grant.id, 'grantId');
    assertSafeId(snapshotId, 'snapshotId');

    const canonicalHost = this.assertSafeHostDir(grant.hostPath);
    const { meta, expectedDataDir } = this.resolveVerifiedSnapshotDataDir(grant.id, snapshotId);

    // 0. Codex Appendix B Compensation Guard: verify live directory still matches expectedCurrentSnapshotId BEFORE mutating!
    if (opts?.expectedCurrentSnapshotId) {
      const { expectedDataDir: expectedCurrentDir } = this.resolveVerifiedSnapshotDataDir(
        grant.id,
        opts.expectedCurrentSnapshotId,
      );
      const liveVsExpected = await this.previewDiffAsync(canonicalHost, expectedCurrentDir, {
        mode: 'strict_hash',
      });
      if (
        liveVsExpected.added.length > 0 ||
        liveVsExpected.modified.length > 0 ||
        liveVsExpected.deleted.length > 0
      ) {
        throw new RestoreError(
          'COMPENSATION_DRIFT_CONFLICT',
          `Live directory "${grant.mountName}" drifted from expected snapshot "${opts.expectedCurrentSnapshotId}" before compensation; refusing to overwrite external edits`,
          {
            hasMutatedDisk: false,
            details: {
              expectedCurrentSnapshotId: opts.expectedCurrentSnapshotId,
              drift: liveVsExpected,
            },
          },
        );
      }
    }

    // 1. Build immutable restore plan asynchronously BEFORE mutating disk (checks .git subtree conflicts + records SHA-256 baselines)
    const plan = await this.buildImmutableRestorePlanAsync(canonicalHost, expectedDataDir);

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

    // 5. Restore modified and deleted entries using batch CoW clone staging (zero per-file fork storm!)
    const stagedTemps: string[] = [];
    try {
      // Ensure parent directories exist and prepare sibling temp paths for all regular files
      interface PreparedFileStage {
        item: PlannedRestoreItem;
        dst: string;
        tmpDst: string;
        mode: number;
      }
      const fileStages: PreparedFileStage[] = [];
      const symlinkItems: Array<{ item: PlannedRestoreItem; dst: string }> = [];

      for (const item of plan.restoreItems) {
        assertRootUnchanged();
        const dst = path.join(canonicalHost, ...item.segs);
        ensureRealDirsInsideRootStrict(canonicalHost, item.segs.slice(0, -1), hasMutatedDisk);
        assertFingerprintMatchesLive(dst, item.relPath, item.baseline, hasMutatedDisk);

        if (item.snapEntry.kind === 'symlink') {
          symlinkItems.push({ item, dst });
        } else {
          const tmpDst = path.join(
            path.dirname(dst),
            `.bp-restore.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
          );
          stagedTemps.push(tmpDst);
          fileStages.push({
            item,
            dst,
            tmpDst,
            mode: item.snapEntry.mode,
          });
        }
      }

      // 5a. Batch APFS CoW clone ALL regular files in ONE daemon call; copy fallback on EXDEV/error
      if (fileStages.length > 0) {
        const cloneResults = await this.fastFs.cloneBatchAsync(
          fileStages.map((s) => ({ src: s.item.snapEntry.absPath, dst: s.tmpDst })),
        );
        for (let i = 0; i < fileStages.length; i += 1) {
          const stage = fileStages[i]!;
          const res = cloneResults[i];
          if (res === 'OK') {
            // Normalize mode on cloned CAS 0o400 blob back to snapshot's recorded mode!
            if (typeof process.getuid === 'function') {
              fs.chmodSync(stage.tmpDst, stage.mode & 0o777);
            }
          } else {
            try {
              fs.rmSync(stage.tmpDst, { force: true });
            } catch {}
            copyFileNoFollowToExclusive(stage.item.snapEntry.absPath, stage.tmpDst, stage.mode);
          }
        }
      }

      // 5b. Atomically publish staged regular files after final per-entry drift check
      for (const stage of fileStages) {
        assertRootUnchanged();
        assertFingerprintMatchesLive(stage.dst, stage.item.relPath, stage.item.baseline, hasMutatedDisk);

        if (stage.item.baseline.kind === 'directory') {
          removeVerifiedEmptyNonGitDirTree(stage.dst, hasMutatedDisk);
          hasMutatedDisk = true;
        } else if (stage.item.baseline.kind === 'symlink') {
          fs.unlinkSync(stage.dst);
          hasMutatedDisk = true;
        }
        fs.renameSync(stage.tmpDst, stage.dst);
        hasMutatedDisk = true;
      }

      // 5c. Restore symlinks
      for (const { item, dst } of symlinkItems) {
        assertRootUnchanged();
        assertFingerprintMatchesLive(dst, item.relPath, item.baseline, hasMutatedDisk);
        if (item.baseline.kind === 'directory') {
          removeVerifiedEmptyNonGitDirTree(dst, hasMutatedDisk);
          hasMutatedDisk = true;
        } else if (item.baseline.kind === 'file' || item.baseline.kind === 'symlink') {
          fs.unlinkSync(dst);
          hasMutatedDisk = true;
        }
        fs.symlinkSync(item.snapEntry.linkTarget ?? '', dst);
        hasMutatedDisk = true;
      }
    } finally {
      // Clean up any unpublished sibling `.bp-restore.*.tmp` staging files on error
      for (const tmpPath of stagedTemps) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    }

    // 6. Remove empty directories that did not exist in snapshot (strictly preserving .git!)
    await removeEmptyNonGitDirsAsync(canonicalHost, expectedDataDir, plan.casDirSet);

    if (opts?.afterMutateBeforeVerifyHook) {
      await opts.afterMutateBeforeVerifyHook();
    }

    // 7. Terminal strict_hash verification pass: confirm non-.git diff is strictly zero
    const verifiedDiff = await this.previewDiffAsync(canonicalHost, expectedDataDir, {
      mode: 'strict_hash',
    });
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
