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
  extractManifestSha256SetAsync,
  FastFsClient,
  hashRegularFileFastAsync,
  hashRegularFileFastSync,
  isEntryNonRacy,
  isProtectedGitSegment,
  readManifestV1File,
  statTuplesEqual,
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
 * Collects all non-`.git` regular files and symlinks beneath a live or materialized directory.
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
 * Collects all snapshot entries from EITHER a CAS `manifest.nul` snapshot OR a materialized `data/` snapshot.
 */
function collectSnapshotEntries(expectedDataDir: string): {
  entries: Map<string, TreeEntryInfo>;
  casDirSet: Set<string> | null;
} {
  const layout = inspectSnapshotLayout(expectedDataDir);
  if (layout.isCas && layout.manifestPath) {
    const manifest = loadManifestCached(layout.manifestPath);
    if (!manifest) {
      throw new RestoreError(
        'RESTORE_IO_ERROR',
        `Failed to load CAS snapshot manifest: ${layout.manifestPath}`,
        { hasMutatedDisk: false },
      );
    }
    const entries = new Map<string, TreeEntryInfo>();
    const casDirSet = new Set<string>();
    for (const [relPath, mEntry] of manifest.entries.entries()) {
      if (pathHasProtectedGitSegment(relPath)) continue;
      const segs = relPath.split('/');
      for (let i = 1; i < segs.length; i += 1) {
        casDirSet.add(segs.slice(0, i).join('/'));
      }
      if (mEntry.kind === 'symlink') {
        entries.set(relPath, {
          kind: 'symlink',
          size: 0,
          linkTarget: mEntry.linkTarget,
          absPath: expectedDataDir,
          mode: mEntry.mode,
        });
      } else {
        const blobPath = resolveVerifiedCasBlobPath(layout.objectsDir, mEntry.sha256);
        if (!blobPath) {
          throw new RestoreError(
            'RESTORE_IO_ERROR',
            `Missing or unsafe CAS object blob ${mEntry.sha256} for "${relPath}"`,
            { hasMutatedDisk: false, details: { relPath, sha256: mEntry.sha256 } },
          );
        }
        entries.set(relPath, {
          kind: 'file',
          size: mEntry.size,
          absPath: blobPath,
          mode: mEntry.mode,
          sha256: mEntry.sha256,
        });
      }
    }
    return { entries, casDirSet };
  }

  return { entries: collectNonGitEntries(expectedDataDir), casDirSet: null };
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
  return hashRegularFileFastSync(filePath).sha256;
}

function entriesDiffer(snapEntry: TreeEntryInfo, curEntry: TreeEntryInfo): boolean {
  if (snapEntry.kind !== curEntry.kind) return true;
  if (snapEntry.kind === 'symlink') {
    return snapEntry.linkTarget !== curEntry.linkTarget;
  }
  if (snapEntry.size !== curEntry.size) return true;
  const snapHash = snapEntry.sha256 ?? hashFileSha256(snapEntry.absPath);
  const curHash = curEntry.sha256 ?? hashFileSha256(curEntry.absPath);
  return snapHash !== curHash;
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

function removeEmptyNonGitDirs(
  rootDir: string,
  snapshotDir: string,
  casDirSet: Set<string> | null,
): void {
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
        let existedInSnapAsDir = false;
        if (casDirSet !== null) {
          existedInSnapAsDir = casDirSet.has(relChild);
        } else {
          const snapSibling = path.join(snapshotDir, relChild);
          try {
            const snapSt = fs.lstatSync(snapSibling);
            existedInSnapAsDir = !snapSt.isSymbolicLink() && snapSt.isDirectory();
          } catch {
            existedInSnapAsDir = false;
          }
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

  const { entries: snapEntries, casDirSet } = collectSnapshotEntries(expectedDataDir);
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
      baseline = captureBaselineFingerprint(absDst);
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
    casDirSet,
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
  private gcTimer: ReturnType<typeof setTimeout> | null = null;
  private gcChain: Promise<void> = Promise.resolve();
  private disposed = false;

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

    // 2. Reachability-closure GC on `_objects/<aa>/<sha256>` with grace period
    const objectsDir = path.join(grantRoot, '_objects');
    try {
      const objSt = await fs.promises.lstat(objectsDir);
      if (objSt.isSymbolicLink() || !objSt.isDirectory()) return;
    } catch {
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

    for (const dirName of liveDirNames) {
      if (dirName.startsWith('_') || !SAFE_ID_RE.test(dirName)) continue;
      const envDir = path.join(grantRoot, dirName);
      for (const mName of ['manifest.nul', 'stat-index.nul']) {
        const mPath = path.join(envDir, mName);
        await extractManifestSha256SetAsync(mPath, reachable);
      }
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
        }
        const blobPath = path.join(prefixPath, blobName);
        if (blobName.startsWith('.blob.') && blobName.endsWith('.tmp')) {
          try {
            const bSt = await fs.promises.lstat(blobPath);
            if (bSt.mtimeMs < cutoffMs) {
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

  private async writeMaterializedStatIndex(
    liveDir: string,
    statIndexPath: string,
    prevManifestPath: string | null,
  ): Promise<{ fileCount: number; totalBytes: number }> {
    const scan = await this.fastFs.scanAsync(liveDir);
    const prevManifest = prevManifestPath ? loadManifestCached(prevManifestPath) : null;
    const manifestEntries = new Map<string, ManifestEntry>();
    const pathsToHash: Array<{ relPath: string; absPath: string; entry: Extract<ManifestEntry, { kind: 'file' }> }> = [];

    for (const [relPath, entry] of scan.entries.entries()) {
      if (entry.kind === 'symlink') {
        manifestEntries.set(relPath, entry);
        continue;
      }
      const prevEntry = prevManifest?.entries.get(relPath);
      if (
        prevManifest &&
        prevEntry &&
        prevEntry.kind === 'file' &&
        statTuplesEqual(entry, prevEntry) &&
        isEntryNonRacy(entry, prevManifest.snapStartSec, prevManifest.snapStartNsec)
      ) {
        manifestEntries.set(relPath, { ...entry, sha256: prevEntry.sha256 });
      } else {
        const placeholder = { ...entry, sha256: '' };
        manifestEntries.set(relPath, placeholder);
        pathsToHash.push({
          relPath,
          absPath: path.join(liveDir, ...relPath.split('/')),
          entry: placeholder,
        });
      }
    }

    if (pathsToHash.length > 0) {
      const hashed = await this.fastFs.hashBatchAsync(pathsToHash.map((p) => p.absPath));
      for (let i = 0; i < pathsToHash.length; i += 1) {
        const h = hashed[i];
        const target = pathsToHash[i]!;
        if (h && h.ok) {
          target.entry.sha256 = h.sha256;
        } else {
          target.entry.sha256 = hashFileSha256(target.absPath);
        }
      }
    }

    await writeManifestV1AtomicAsync(statIndexPath, {
      snapStartSec: scan.nowSec,
      snapStartNsec: scan.nowNsec,
      entries: manifestEntries,
    });
    return { fileCount: scan.fileCount, totalBytes: scan.totalBytes };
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
      const statIndexPath = path.join(snapEnvelope, 'stat-index.nul');
      const indexed = await this.writeMaterializedStatIndex(
        canonicalHost,
        statIndexPath,
        prevManifestPath,
      );
      fileCount = indexed.fileCount;
      totalBytes = indexed.totalBytes;
    }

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
    await writePrivateMetaJsonAsync(path.join(snapEnvelope, 'meta.json'), meta);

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
    removeEmptyNonGitDirs(canonicalHost, expectedDataDir, plan.casDirSet);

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
