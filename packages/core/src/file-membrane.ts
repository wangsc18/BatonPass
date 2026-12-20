/**
 * Permeable File Membrane — APFS Copy-on-Write Sandbox Drop Ingestor (#237 Wave 3, hardened P0-1).
 *
 * Security invariants:
 * - 100% human-initiated on the host (drag-and-drop onto glass or native open dialog); ZERO MCP write exposure.
 * - Host originals are 100% read-only and NEVER mutated.
 * - Enforces `folder-sandbox` redlines (blocks system roots, other users' homes, `$HOME` root dir,
 *   `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/Library/Keychains`, Chrome/BatonPass profiles, etc.) PLUS
 *   `isSensitiveHandoffFilename` credential file interception (`.env*`, `*.pem`, `*.key`, `id_rsa*`,
 *   `*.kdbx`, `*.p12`, `*.pfx`, `.npmrc`, etc.).
 * - P0-1 Isolation & Atomic Publish Order:
 *   1. All cloning, bounded copying, permission normalization, secret/symlink scrubbing, and read-only
 *      post-scrub verification happen strictly inside a host-private `0o700` same-volume `.staging/<batch>`
 *      directory that is NEVER mounted into the Guest VM (`st_dev` verified equal to `inboxDir`).
 *   2. Both clone and copy paths enforce entry-count, byte-size, directory-depth, and time quotas, loop
 *      on POSIX short writes, and fail closed on ANY filesystem error (`readdir`/`lstat`/`unlink`/`rm`/`chmod`).
 *   3. Only after a read-only verification pass proves zero forbidden files, zero symlinks, zero special
 *      files, and normalized permissions is the staged artifact published atomically into `inboxDir`
 *      without ever overwriting pre-existing files (files via `EEXIST`-safe `linkSync`+`unlinkSync`;
 *      directories via staging-locked non-overwriting `renameSync`).
 *   4. Any failure cleans up ONLY our private `<stagingBatch>` and NEVER deletes pre-existing files in `inboxDir`.
 * - NEVER returns `hostPath` in `VmMembraneDropItem` (strictly `guestPath` under `/Volumes/My Shared Files/...`).
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VmMembraneDropItem } from '@batonpass/protocol';
import { GUEST_SHARED_FILES_ROOT, isSensitiveHandoffFilename } from './folder-handoff.js';
import { validateHostFolderForGrant } from './folder-sandbox.js';
import { ensurePrivateUserDir } from './live-state.js';

export const MEMBRANE_INBOX_MOUNT_NAME = 'BatonPass Inbox';
export const MEMBRANE_INBOX_GUEST_ROOT = `${GUEST_SHARED_FILES_ROOT}/${MEMBRANE_INBOX_MOUNT_NAME}`;
export const MAX_MEMBRANE_DROPS_PER_BATCH = 12;
export const MAX_MEMBRANE_FALLBACK_COPY_BYTES = 256 * 1024 * 1024; // 256 MiB
export const MAX_MEMBRANE_DIRECTORY_DEPTH = 32;
export const MAX_MEMBRANE_ITEM_DURATION_MS = 30_000;

const MAX_SCRUB_AND_MEASURE_ENTRIES = 8_000;
const MAX_SAFE_FILENAME_CHARS = 96;
const SAFE_VM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const IS_CASE_INSENSITIVE_FS = process.platform === 'darwin';
const PUBLISH_LOCK_STALE_MS = 30_000;
const PUBLISH_LOCK_TIMEOUT_MS = 10_000;
const FORBIDDEN_NESTED_DIRS = new Set(['.ssh', '.gnupg', '.aws', 'secrets']);

/**
 * Resolves the private `0o700` host Permeable Membrane Inbox directory outside
 * `~/Library/Application Support/BatonPass` (which `HostFolderPolicy` & `folder-sandbox`
 * intentionally hard-block as a sensitive directory!).
 *
 * Lives on the internal APFS volume (`~/Library/Caches/BatonPass/membrane-inbox/<vmId>`) so:
 * 1. `HostFolderPolicy.validateFolders` (`--folders-json` & `vm.set_folders`) accepts it without
 *    weakening the `Library/Application Support/BatonPass` redline;
 * 2. Dropping files from `~/Desktop`/`~/Documents`/`~/Downloads` uses zero-disk APFS `clonefile(2)`.
 */
export function resolveMembraneInboxDir(
  vmId = 'default',
  homeDir: string = os.homedir(),
): string {
  const safeId = SAFE_VM_ID_RE.test(vmId) ? vmId : 'default';
  return path.join(homeDir, 'Library', 'Caches', 'BatonPass', 'membrane-inbox', safeId);
}

/**
 * Resolves the host-private, unmounted same-volume staging directory sibling to `inboxDir`.
 * Because `inboxDir` itself is the VirtioFS share root, `path.join(path.dirname(inboxDir), '.staging')`
 * resides on the exact same filesystem volume (`st_dev`) while staying 100% invisible to Guest macOS.
 */
export function resolveMembraneStagingDir(inboxDir: string): string {
  const resolved = path.resolve(inboxDir);
  return path.join(path.dirname(resolved), '.staging');
}

/**
 * Ensures the host Permeable Membrane Inbox directory exists with strict `0o700` user-only
 * permissions and fails closed if it (or an immediate parent) is a symlink or has broad mode.
 */
export function ensureMembraneInboxDir(inboxDir: string): string {
  return ensurePrivateUserDir(inboxDir);
}

function normalizeSandboxFileMode(origMode: number): number {
  // Strip group/other bits (0o077) for host privacy, guarantee u+rw so Guest VirtioFS can edit sandbox copies freely.
  return (origMode & 0o100) !== 0 ? 0o700 : 0o600;
}

/** System trees hard-blocked for both files and directories outside `$HOME` (parity with `folder-sandbox`). */
const BLOCKED_SYSTEM_TREES = [
  '/System',
  '/Library',
  '/Applications',
  '/private',
  '/etc',
  '/var',
  '/usr',
  '/bin',
  '/sbin',
  '/dev',
  '/cores',
  '/opt',
];

/** Sensitive `$HOME` subtrees hard-blocked for files and directories (parity with `folder-sandbox`). */
const SENSITIVE_HOME_REL_PATHS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  path.join('.config', 'gcloud'),
  '.batonpass',
  path.join('Library', 'Keychains'),
  path.join('Library', 'Safari'),
  path.join('Library', 'Messages'),
  path.join('Library', 'Mail'),
  path.join('Library', 'Cookies'),
  path.join('Library', 'Application Support', 'Google', 'Chrome'),
  path.join('Library', 'Application Support', 'Arc'),
  path.join('Library', 'Application Support', 'BatonPass'),
];

export type MembraneRejectionCode =
  | 'BATCH_LIMIT_EXCEEDED'
  | 'INVALID_PATH'
  | 'NOT_FOUND'
  | 'SYMLINK_FORBIDDEN'
  | 'UNSUPPORTED_FILE_TYPE'
  | 'FORBIDDEN_SYSTEM_PATH'
  | 'FORBIDDEN_HOME_ROOT'
  | 'FORBIDDEN_SENSITIVE_PATH'
  | 'FORBIDDEN_CONTAINS_SENSITIVE'
  | 'FORBIDDEN_SENSITIVE_FILE'
  | 'FORBIDDEN_SELF_INBOX'
  | 'SIZE_LIMIT_EXCEEDED'
  | 'INGEST_FAILED';

export interface MembraneRejectedItem {
  /** Sanitized display basename (never raw hostPath). */
  displayName: string;
  code: MembraneRejectionCode;
  reason: string;
}

export interface MembraneScrubFsOps {
  readdirSync: (p: string) => string[];
  lstatSync: (p: string) => fs.Stats;
  unlinkSync: (p: string) => void;
  rmSync: (p: string, opts: fs.RmOptions) => void;
  chmodSync: (p: string, mode: number) => void;
}

const DEFAULT_SCRUB_FS_OPS: MembraneScrubFsOps = {
  readdirSync: (p) => fs.readdirSync(p),
  lstatSync: (p) => fs.lstatSync(p),
  unlinkSync: (p) => fs.unlinkSync(p),
  rmSync: (p, opts) => fs.rmSync(p, opts),
  chmodSync: (p, mode) => fs.chmodSync(p, mode),
};

export interface MembraneIngestOptions {
  /** Dedicated private `0o700` host inbox directory (mounted to Guest as `BatonPass Inbox`). */
  inboxDir: string;
  /** Optional host-private unmounted staging directory on the same volume (defaults to `<dirname(inboxDir)>/.staging`). */
  stagingDir?: string;
  /** Optional path to native `batonpass-clone` binary (`clonefile(2)` `CLONE_NOFOLLOW`). */
  cloneBinaryPath?: string;
  /** VirtioFS mount name inside Guest macOS (defaults to `BatonPass Inbox`). */
  mountName?: string;
  /** Override `$HOME` directory (primarily for deterministic unit tests). */
  homeDir?: string;
  /** Max items accepted per batch (default `12`). */
  maxBatchItems?: number;
  /** Max byte size per item across both clone and fallback copy paths (default `256 MiB`). */
  maxFallbackCopyBytes?: number;
  /** Max nested directory entries scanned during security scrub / fallback copy (default `8000`, fail-closed). */
  maxDirectoryEntries?: number;
  /** Max directory nesting depth allowed (default `32`, fail-closed). */
  maxDirectoryDepth?: number;
  /** Max processing wall time per item in milliseconds (default `30_000`, fail-closed). */
  maxItemDurationMs?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
  /** Optional filesystem operation overrides for deterministic fail-closed fault-injection unit tests. */
  scrubFsOps?: Partial<MembraneScrubFsOps>;
  /** Optional writeSync override for deterministic POSIX short-write unit tests. */
  writeSyncImpl?: (fd: number, buf: Buffer, offset: number, length: number) => number;
}

export interface MembraneIngestResult {
  inboxMountName: string;
  inboxGuestRoot: string;
  drops: VmMembraneDropItem[];
  rejected: MembraneRejectedItem[];
}

function makeMembraneError(message: string, membraneCode: MembraneRejectionCode): Error {
  return Object.assign(new Error(message), { membraneCode });
}

function extractMembraneCode(err: unknown): MembraneRejectionCode | null {
  if (err && typeof err === 'object' && 'membraneCode' in err) {
    const raw = (err as { membraneCode?: unknown }).membraneCode;
    if (typeof raw === 'string' && raw.length > 0) {
      return raw as MembraneRejectionCode;
    }
  }
  return null;
}

function normCmp(p: string): string {
  const cleaned = path.resolve(p).replace(/\/+$/, '') || '/';
  return IS_CASE_INSENSITIVE_FS ? cleaned.toLowerCase() : cleaned;
}

function isEqualPath(a: string, b: string): boolean {
  return normCmp(a) === normCmp(b);
}

function isSameOrDescendant(candidate: string, base: string): boolean {
  const c = normCmp(candidate);
  const b = normCmp(base);
  if (b === '/') return true;
  return c === b || c.startsWith(`${b}/`);
}

function resolveRealIfPossible(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function defaultCloneBinaryPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'macos-vm', 'bin', 'batonpass-clone');
}

function execFilePromise(
  bin: string,
  args: string[],
  timeoutMs = MAX_MEMBRANE_ITEM_DURATION_MS,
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

function safeDisplayName(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '(invalid)';
  const base = path.basename(rawPath.replace(/\0/g, '').trim());
  const cleaned = base.replace(/[\x00-\x1f\x7f/\\:]+/g, '_').trim();
  return cleaned ? cleaned.slice(0, 64) : '(item)';
}

/**
 * Sanitizes a dropped file/folder basename into a safe single path segment (no separators,
 * control chars, NULs, leading dots, or `.`/`..`) while preserving file extension on truncation.
 */
export function sanitizeMembraneFileName(rawName: string): string {
  const stripped = (rawName ?? '')
    .replace(/[\x00-\x1f\x7f/\\:]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!stripped || stripped === '.' || stripped === '..') {
    return 'dropped-item';
  }
  if (stripped.length <= MAX_SAFE_FILENAME_CHARS) {
    return stripped;
  }
  const ext = path.extname(stripped);
  if (ext && ext.length <= 16 && ext.length < stripped.length) {
    const stemLimit = Math.max(8, MAX_SAFE_FILENAME_CHARS - ext.length);
    return `${stripped.slice(0, stemLimit).trim()}${ext}`;
  }
  return stripped.slice(0, MAX_SAFE_FILENAME_CHARS).trim();
}

function buildDisambiguatedCandidates(sanitizedName: string, startIndex = 1): string[] {
  const candidates: string[] = [];
  if (startIndex <= 1) {
    candidates.push(sanitizedName);
  }
  const ext = path.extname(sanitizedName);
  const hasExt = ext.length > 0 && ext.length <= 16 && ext.length < sanitizedName.length;
  const stem = hasExt ? sanitizedName.slice(0, -ext.length) : sanitizedName;
  const suffixExt = hasExt ? ext : '';

  const firstSuffix = Math.max(2, startIndex);
  for (let i = firstSuffix; i < firstSuffix + 10_000; i += 1) {
    candidates.push(`${stem}-${i}${suffixExt}`);
  }
  candidates.push(`${stem}-${crypto.randomBytes(4).toString('hex')}${suffixExt}`);
  return candidates;
}

function validateHostFileRedlines(
  realPath: string,
  homeReal: string,
  inboxReal: string,
  stagingReal: string,
): { ok: true } | { ok: false; code: MembraneRejectionCode; reason: string } {
  if (
    isEqualPath(realPath, inboxReal) ||
    isSameOrDescendant(realPath, inboxReal) ||
    isEqualPath(realPath, stagingReal) ||
    isSameOrDescendant(realPath, stagingReal)
  ) {
    return {
      ok: false,
      code: 'FORBIDDEN_SELF_INBOX',
      reason: '目标文件已位于沙盒投喂箱或暂存区内，无需重复投喂',
    };
  }

  const baseName = path.basename(realPath);
  if (isSensitiveHandoffFilename(baseName)) {
    return {
      ok: false,
      code: 'FORBIDDEN_SENSITIVE_FILE',
      reason: `安全红线：禁止投喂敏感凭据/密钥文件 "${baseName}"`,
    };
  }

  if (isEqualPath(realPath, '/') || isEqualPath(realPath, '/Volumes')) {
    return {
      ok: false,
      code: 'FORBIDDEN_SYSTEM_PATH',
      reason: '安全红线：禁止投喂系统根路径',
    };
  }

  const underHome = isSameOrDescendant(realPath, homeReal);
  if (!underHome) {
    for (const sysRoot of BLOCKED_SYSTEM_TREES) {
      const sysReal = resolveRealIfPossible(sysRoot);
      if (isSameOrDescendant(realPath, sysRoot) || isSameOrDescendant(realPath, sysReal)) {
        return {
          ok: false,
          code: 'FORBIDDEN_SYSTEM_PATH',
          reason: `安全红线：禁止投喂系统目录 "${sysRoot}" 下的文件`,
        };
      }
    }
    if (isEqualPath(realPath, '/Users') || isSameOrDescendant(realPath, '/Users')) {
      return {
        ok: false,
        code: 'FORBIDDEN_SYSTEM_PATH',
        reason: '安全红线：禁止投喂其他用户目录下的文件',
      };
    }
  }

  for (const rel of SENSITIVE_HOME_REL_PATHS) {
    const absSensitive = path.join(homeReal, rel);
    const sensitiveReal = resolveRealIfPossible(absSensitive);
    for (const target of [absSensitive, sensitiveReal]) {
      if (isSameOrDescendant(realPath, target)) {
        return {
          ok: false,
          code: 'FORBIDDEN_SENSITIVE_PATH',
          reason: `安全红线：禁止投喂敏感目录 "~/${rel}" 下的文件`,
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Writes the full slice `[0, length)` of `buf` to `fd`, looping cleanly on POSIX short writes
 * and failing closed if the kernel returns `<= 0` bytes written.
 */
export function writeAllFdSync(
  fd: number,
  buf: Buffer,
  length: number,
  writeSyncImpl: (fd: number, buf: Buffer, offset: number, length: number) => number = fs.writeSync,
): void {
  let offset = 0;
  while (offset < length) {
    const written = writeSyncImpl(fd, buf, offset, length - offset);
    if (typeof written !== 'number' || !Number.isFinite(written) || written <= 0) {
      throw makeMembraneError(
        `Short/zero write while copying staged file (${offset}/${length} bytes written)`,
        'INGEST_FAILED',
      );
    }
    offset += written;
  }
}

interface CopyBudget {
  remainingBytes: number;
  entries: number;
  maxEntries: number;
  maxDepth: number;
  deadlineMs: number;
  now: () => number;
  writeSyncImpl: (fd: number, buf: Buffer, offset: number, length: number) => number;
}

function checkDeadline(deadlineMs: number, now: () => number, phase: string): void {
  if (now() > deadlineMs) {
    throw makeMembraneError(`Item processing exceeded time quota during ${phase}`, 'INGEST_FAILED');
  }
}

/**
 * Copies a single regular file using `O_NOFOLLOW` without mutating the source,
 * looping on POSIX short writes and enforcing cumulative byte and time quotas.
 */
function copyRegularFileSafeBounded(
  srcFile: string,
  dstFile: string,
  budget: CopyBudget,
): number {
  checkDeadline(budget.deadlineMs, budget.now, 'file copy');
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const srcFd = fs.openSync(srcFile, openFlags);
  try {
    const st = fs.fstatSync(srcFd);
    if (!st.isFile()) {
      throw makeMembraneError('Source is not a regular file', 'UNSUPPORTED_FILE_TYPE');
    }
    if (st.size > budget.remainingBytes) {
      throw makeMembraneError('Item exceeds byte size limit for sandbox ingest', 'SIZE_LIMIT_EXCEEDED');
    }
    const dstFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);
    const sandboxMode = normalizeSandboxFileMode(st.mode);
    const dstFd = fs.openSync(dstFile, dstFlags, sandboxMode);
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      let copied = 0;
      let n = 0;
      while ((n = fs.readSync(srcFd, buf, 0, buf.length, null)) > 0) {
        checkDeadline(budget.deadlineMs, budget.now, 'file copy');
        copied += n;
        if (copied > budget.remainingBytes) {
          throw makeMembraneError('Item grew past byte size limit during copy', 'SIZE_LIMIT_EXCEEDED');
        }
        writeAllFdSync(dstFd, buf, n, budget.writeSyncImpl);
      }
      if (typeof process.getuid === 'function') {
        fs.fchmodSync(dstFd, sandboxMode);
      }
      budget.remainingBytes -= copied;
      return copied;
    } finally {
      fs.closeSync(dstFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
}

/**
 * Safe recursive copy into private staging: strictly uses `lstatSync`, NEVER follows symlinks
 * (skips nested symlinks & sensitive credential files/dirs), rejects special files, fails closed
 * on ANY filesystem error, and enforces entry/byte/depth/time quotas.
 */
function copyDirectorySafeBounded(
  srcDir: string,
  dstDir: string,
  budget: CopyBudget,
  relPrefix = '',
  depth = 0,
): number {
  checkDeadline(budget.deadlineMs, budget.now, 'directory copy');
  if (depth > budget.maxDepth) {
    throw makeMembraneError(
      `Directory exceeds maximum nesting depth (${budget.maxDepth})`,
      'SIZE_LIMIT_EXCEEDED',
    );
  }

  const srcStat = fs.lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw makeMembraneError('Source must be a non-symlink directory', 'SYMLINK_FORBIDDEN');
  }
  fs.mkdirSync(dstDir, { recursive: false, mode: 0o700 });
  if (typeof process.getuid === 'function') {
    fs.chmodSync(dstDir, 0o700);
  }
  let totalCopied = 0;

  // Fail-closed: any readdirSync or lstatSync error aborts the entire item!
  const entries = fs.readdirSync(srcDir);
  for (const name of entries) {
    checkDeadline(budget.deadlineMs, budget.now, 'directory copy');
    budget.entries += 1;
    if (budget.entries > budget.maxEntries) {
      throw makeMembraneError(
        `Directory exceeds ${budget.maxEntries}-entry limit for sandbox ingest`,
        'SIZE_LIMIT_EXCEEDED',
      );
    }
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    const srcChild = path.join(srcDir, name);
    const dstChild = path.join(dstDir, name);

    const st = fs.lstatSync(srcChild);
    if (st.isSymbolicLink()) {
      // Never follow or leak host symlinks into VM sandbox inbox
      continue;
    }
    if (st.isDirectory()) {
      const lower = name.toLowerCase();
      if (FORBIDDEN_NESTED_DIRS.has(lower)) {
        continue;
      }
      totalCopied += copyDirectorySafeBounded(srcChild, dstChild, budget, relPath, depth + 1);
    } else if (st.isFile()) {
      if (isSensitiveHandoffFilename(relPath)) {
        continue;
      }
      totalCopied += copyRegularFileSafeBounded(srcChild, dstChild, budget);
    } else {
      throw makeMembraneError(
        `Unsupported special file inside directory: "${name}"`,
        'UNSUPPORTED_FILE_TYPE',
      );
    }
  }
  return totalCopied;
}

export interface ScrubQuotas {
  maxEntries: number;
  maxBytes: number;
  maxDepth: number;
  deadlineMs: number;
  now?: () => number;
  fsOps?: Partial<MembraneScrubFsOps>;
}

/**
 * Strictly fail-closed post-clone scrub on a STAGED copy inside the host-private `.staging` dir
 * (NEVER touches host originals and NEVER runs inside the mounted `inboxDir`).
 *
 * - ANY error in `readdirSync` / `lstatSync` / `unlinkSync` / `rmSync` / `chmodSync` aborts immediately.
 * - Enforces entry count, cumulative byte size, directory depth, and wall-time quotas.
 * - Removes nested symlinks, sensitive dirs (`.ssh`/`.gnupg`/`.aws`/`secrets`), and sensitive credential files.
 * - Rejects special files (FIFO/socket/device) with `UNSUPPORTED_FILE_TYPE`.
 */
export function scrubClonedDirAndMeasure(rootCopyDir: string, quotas: ScrubQuotas): number {
  const ops: MembraneScrubFsOps = { ...DEFAULT_SCRUB_FS_OPS, ...(quotas.fsOps ?? {}) };
  const nowFn = quotas.now ?? (() => Date.now());
  let totalBytes = 0;
  let visited = 0;

  const rootSt = ops.lstatSync(rootCopyDir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw makeMembraneError('Staged clone root must be a non-symlink directory', 'SYMLINK_FORBIDDEN');
  }
  if (typeof process.getuid === 'function') {
    ops.chmodSync(rootCopyDir, 0o700);
  }

  const walk = (absDir: string, relPrefix: string, depth: number) => {
    checkDeadline(quotas.deadlineMs, nowFn, 'sandbox scrub');
    if (depth > quotas.maxDepth) {
      throw makeMembraneError(
        `Directory exceeds maximum nesting depth (${quotas.maxDepth})`,
        'SIZE_LIMIT_EXCEEDED',
      );
    }

    const entries = ops.readdirSync(absDir);
    for (const name of entries) {
      checkDeadline(quotas.deadlineMs, nowFn, 'sandbox scrub');
      visited += 1;
      if (visited > quotas.maxEntries) {
        throw makeMembraneError(
          `Directory exceeds ${quotas.maxEntries}-entry limit for sandbox security scrub`,
          'SIZE_LIMIT_EXCEEDED',
        );
      }
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      const st = ops.lstatSync(absChild);

      if (st.isSymbolicLink()) {
        ops.unlinkSync(absChild);
        continue;
      }
      if (st.isDirectory()) {
        const lower = name.toLowerCase();
        if (FORBIDDEN_NESTED_DIRS.has(lower)) {
          // Ensure directory tree is writable by owner before recursive removal so read-only subdirs cannot stall rmSync
          if (typeof process.getuid === 'function') {
            ops.chmodSync(absChild, 0o700);
          }
          ops.rmSync(absChild, { recursive: true, force: false });
          continue;
        }
        if (typeof process.getuid === 'function') {
          ops.chmodSync(absChild, 0o700);
        }
        walk(absChild, relChild, depth + 1);
      } else if (st.isFile()) {
        if (isSensitiveHandoffFilename(relChild)) {
          ops.unlinkSync(absChild);
          continue;
        }
        totalBytes += st.size;
        if (totalBytes > quotas.maxBytes) {
          throw makeMembraneError(
            `Directory exceeds byte size limit (${quotas.maxBytes} bytes) for sandbox ingest`,
            'SIZE_LIMIT_EXCEEDED',
          );
        }
        if (typeof process.getuid === 'function') {
          ops.chmodSync(absChild, normalizeSandboxFileMode(st.mode));
        }
      } else {
        throw makeMembraneError(
          `Unsupported special file in staged directory: "${name}"`,
          'UNSUPPORTED_FILE_TYPE',
        );
      }
    }
  };

  walk(rootCopyDir, '', 0);
  return totalBytes;
}

export interface VerifyStagedArtifactOptions {
  expectedIsDirectory: boolean;
  maxEntries: number;
  maxBytes: number;
  maxDepth: number;
  deadlineMs: number;
  now?: () => number;
  fsOps?: Partial<Pick<MembraneScrubFsOps, 'readdirSync' | 'lstatSync'>>;
}

/**
 * Read-only post-scrub verification pass executed on a staged artifact BEFORE atomic publication
 * into `inboxDir`. Confirms zero symlinks, zero forbidden dirs/files, zero special files,
 * normalized owner-only permissions (`mode & 0o077 === 0`), and quota compliance.
 */
export function verifyStagedArtifactClean(
  stagedPath: string,
  opts: VerifyStagedArtifactOptions,
): number {
  const readdirSync = opts.fsOps?.readdirSync ?? fs.readdirSync;
  const lstatSync = opts.fsOps?.lstatSync ?? fs.lstatSync;
  const nowFn = opts.now ?? (() => Date.now());
  const isPosix = typeof process.getuid === 'function';

  checkDeadline(opts.deadlineMs, nowFn, 'post-scrub verification');
  const rootSt = lstatSync(stagedPath);
  if (rootSt.isSymbolicLink()) {
    throw makeMembraneError('Post-scrub verification failed: staged root is a symlink', 'SYMLINK_FORBIDDEN');
  }
  if (opts.expectedIsDirectory) {
    if (!rootSt.isDirectory()) {
      throw makeMembraneError('Post-scrub verification failed: staged root is not a directory', 'INGEST_FAILED');
    }
    if (isPosix && ((rootSt.mode & 0o077) !== 0 || (rootSt.mode & 0o700) !== 0o700)) {
      throw makeMembraneError('Post-scrub verification failed: staged directory permissions not normalized', 'INGEST_FAILED');
    }
  } else {
    if (!rootSt.isFile()) {
      throw makeMembraneError('Post-scrub verification failed: staged root is not a regular file', 'UNSUPPORTED_FILE_TYPE');
    }
    if (rootSt.size > opts.maxBytes) {
      throw makeMembraneError('Post-scrub verification failed: staged file exceeds byte limit', 'SIZE_LIMIT_EXCEEDED');
    }
    if (isPosix && ((rootSt.mode & 0o077) !== 0 || (rootSt.mode & 0o600) !== 0o600)) {
      throw makeMembraneError('Post-scrub verification failed: staged file permissions not normalized', 'INGEST_FAILED');
    }
    return rootSt.size;
  }

  let totalBytes = 0;
  let visited = 0;

  const verifyDir = (absDir: string, relPrefix: string, depth: number) => {
    checkDeadline(opts.deadlineMs, nowFn, 'post-scrub verification');
    if (depth > opts.maxDepth) {
      throw makeMembraneError('Post-scrub verification failed: directory depth exceeded', 'SIZE_LIMIT_EXCEEDED');
    }
    const entries = readdirSync(absDir);
    for (const name of entries) {
      checkDeadline(opts.deadlineMs, nowFn, 'post-scrub verification');
      visited += 1;
      if (visited > opts.maxEntries) {
        throw makeMembraneError('Post-scrub verification failed: entry limit exceeded', 'SIZE_LIMIT_EXCEEDED');
      }
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(absChild);

      if (st.isSymbolicLink()) {
        throw makeMembraneError(
          `Post-scrub verification failed: residual symlink "${relChild}"`,
          'SYMLINK_FORBIDDEN',
        );
      }
      if (st.isDirectory()) {
        if (FORBIDDEN_NESTED_DIRS.has(name.toLowerCase())) {
          throw makeMembraneError(
            `Post-scrub verification failed: residual sensitive directory "${relChild}"`,
            'FORBIDDEN_SENSITIVE_PATH',
          );
        }
        if (isPosix && ((st.mode & 0o077) !== 0 || (st.mode & 0o700) !== 0o700)) {
          throw makeMembraneError(
            `Post-scrub verification failed: non-normalized directory mode on "${relChild}"`,
            'INGEST_FAILED',
          );
        }
        verifyDir(absChild, relChild, depth + 1);
      } else if (st.isFile()) {
        if (isSensitiveHandoffFilename(relChild)) {
          throw makeMembraneError(
            `Post-scrub verification failed: residual sensitive file "${relChild}"`,
            'FORBIDDEN_SENSITIVE_FILE',
          );
        }
        if (isPosix && ((st.mode & 0o077) !== 0 || (st.mode & 0o600) !== 0o600)) {
          throw makeMembraneError(
            `Post-scrub verification failed: non-normalized file mode on "${relChild}"`,
            'INGEST_FAILED',
          );
        }
        totalBytes += st.size;
        if (totalBytes > opts.maxBytes) {
          throw makeMembraneError('Post-scrub verification failed: byte limit exceeded', 'SIZE_LIMIT_EXCEEDED');
        }
      } else {
        throw makeMembraneError(
          `Post-scrub verification failed: unsupported special file "${relChild}"`,
          'UNSUPPORTED_FILE_TYPE',
        );
      }
    }
  };

  verifyDir(stagedPath, '', 0);
  return totalBytes;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Serializes atomic name allocation + publication across concurrent batches/processes using an
 * `O_CREAT | O_EXCL | O_NOFOLLOW` lockfile inside the host-private `.staging` directory.
 */
async function withStagingPublishLock<T>(
  stagingReal: string,
  fn: () => T,
): Promise<T> {
  const lockPath = path.join(stagingReal, '.publish.lock');
  const deadline = Date.now() + PUBLISH_LOCK_TIMEOUT_MS;
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let lockFd: number | null = null;
  while (lockFd === null) {
    try {
      lockFd = fs.openSync(lockPath, openFlags, 0o600);
      fs.writeFileSync(lockFd, `${process.pid}:${Date.now()}\n`, 'utf8');
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      // Recover stale lock left behind by a crashed host process
      try {
        const st = fs.lstatSync(lockPath);
        if (!st.isSymbolicLink() && Date.now() - st.mtimeMs > PUBLISH_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // lock already vanished
        continue;
      }
      if (Date.now() >= deadline) {
        throw makeMembraneError('Timed out acquiring membrane publish lock', 'INGEST_FAILED');
      }
      await sleepMs(10);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(lockFd);
    } catch {}
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

/**
 * Atomically publishes a fully scrubbed & verified staged artifact from the private `.staging` dir
 * into `verifiedInboxDir` without EVER overwriting or deleting any pre-existing inbox entry.
 *
 * - Regular files use kernel-atomic `EEXIST`-safe `fs.linkSync(stagedPath, dstPath)` followed by
 *   `fs.unlinkSync(stagedPath)`, guaranteeing zero overwrite even against external writers.
 * - Directories acquire the private staging publish lock, verify `ENOENT` on `dstPath`, and perform
 *   a same-volume atomic `fs.renameSync(stagedPath, dstPath)`, retrying disambiguated names on collision.
 */
async function publishStagedItemAtomically(
  stagedPath: string,
  verifiedInboxDir: string,
  stagingReal: string,
  baseClean: string,
  isDirectory: boolean,
): Promise<string> {
  return await withStagingPublishLock(stagingReal, () => {
    const candidates = buildDisambiguatedCandidates(baseClean);
    for (const candidate of candidates) {
      const dstPath = path.join(verifiedInboxDir, candidate);
      let exists = true;
      try {
        fs.lstatSync(dstPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          exists = false;
        } else {
          throw err;
        }
      }
      if (exists) continue;

      if (!isDirectory) {
        try {
          // POSIX link(2) is atomic and strictly fails with EEXIST if destination appeared concurrently.
          fs.linkSync(stagedPath, dstPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
            continue;
          }
          throw err;
        }
        // Remove staging link after successful atomic publication
        try {
          fs.unlinkSync(stagedPath);
        } catch {
          // batchDir cleanup will finish removing staging entry
        }
        return candidate;
      }

      try {
        fs.renameSync(stagedPath, dstPath);
        return candidate;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR' || code === 'EISDIR') {
          continue;
        }
        throw err;
      }
    }
    throw makeMembraneError(
      `Could not allocate a conflict-free inbox filename for "${baseClean}"`,
      'INGEST_FAILED',
    );
  });
}

function isUsableCloneBinary(cloneBin: string): boolean {
  try {
    const st = fs.lstatSync(cloneBin);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    fs.accessSync(cloneBin, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function prepareVerifiedStagingRoot(verifiedInboxDir: string, customStagingDir?: string): string {
  const inboxReal = resolveRealIfPossible(verifiedInboxDir);
  const rawStagingDir = customStagingDir
    ? path.resolve(customStagingDir)
    : resolveMembraneStagingDir(verifiedInboxDir);

  if (
    isEqualPath(rawStagingDir, inboxReal) ||
    isSameOrDescendant(rawStagingDir, inboxReal) ||
    isSameOrDescendant(inboxReal, rawStagingDir)
  ) {
    throw new Error(
      `Refusing overlapping membrane staging directory (${rawStagingDir}) with inbox (${inboxReal})`,
    );
  }

  const verifiedStagingDir = ensurePrivateUserDir(rawStagingDir);
  const stagingReal = resolveRealIfPossible(verifiedStagingDir);
  if (
    isEqualPath(stagingReal, inboxReal) ||
    isSameOrDescendant(stagingReal, inboxReal) ||
    isSameOrDescendant(inboxReal, stagingReal)
  ) {
    throw new Error(
      `Refusing overlapping real membrane staging directory (${stagingReal}) with inbox (${inboxReal})`,
    );
  }

  const inboxStat = fs.lstatSync(inboxReal);
  const stagingStat = fs.lstatSync(stagingReal);
  if (inboxStat.dev !== stagingStat.dev) {
    throw new Error(
      `Refusing cross-volume membrane staging directory (staging dev=${stagingStat.dev}, inbox dev=${inboxStat.dev})`,
    );
  }
  return stagingReal;
}

/**
 * Ingests up to 12 human-selected/dropped host paths into the VM's private `0o700` Permeable Membrane
 * inbox using a strict isolate-scrub-verify-then-publish pipeline:
 * 1. Stages into a host-private, unmounted, same-volume `0o700` `.staging/batch-*` directory.
 * 2. Uses APFS CoW `clonefile(2)` (`CLONE_NOFOLLOW`) or short-write-safe bounded fallback copy.
 * 3. Runs fail-closed scrubbing + read-only post-scrub verification (entry/byte/depth/time quotas).
 * 4. Publishes atomically into `inboxDir` without overwriting existing files; failures clean ONLY our batch dir.
 *
 * Host originals remain 100% read-only; returned `VmMembraneDropItem[]` NEVER includes `hostPath`.
 */
export async function ingestHostPathsIntoMembraneInbox(
  hostPaths: readonly string[],
  opts: MembraneIngestOptions,
): Promise<MembraneIngestResult> {
  const inboxMountName = opts.mountName?.trim() || MEMBRANE_INBOX_MOUNT_NAME;
  const inboxGuestRoot = `${GUEST_SHARED_FILES_ROOT}/${inboxMountName}`;
  const maxBatch = Math.max(
    1,
    Math.min(MAX_MEMBRANE_DROPS_PER_BATCH, Math.floor(opts.maxBatchItems ?? MAX_MEMBRANE_DROPS_PER_BATCH)),
  );
  const maxTotalBytes = Math.max(
    1024,
    Math.floor(opts.maxFallbackCopyBytes ?? MAX_MEMBRANE_FALLBACK_COPY_BYTES),
  );
  const maxDirectoryEntries = Math.max(
    1,
    Math.floor(opts.maxDirectoryEntries ?? MAX_SCRUB_AND_MEASURE_ENTRIES),
  );
  const maxDirectoryDepth = Math.max(
    1,
    Math.floor(opts.maxDirectoryDepth ?? MAX_MEMBRANE_DIRECTORY_DEPTH),
  );
  const maxItemDurationMs = Math.max(
    50,
    Math.floor(opts.maxItemDurationMs ?? MAX_MEMBRANE_ITEM_DURATION_MS),
  );
  const nowFn = opts.now ?? (() => Date.now());
  const homeReal = resolveRealIfPossible(opts.homeDir ?? os.homedir());
  const cloneBin = path.resolve(opts.cloneBinaryPath ?? defaultCloneBinaryPath());
  const hasCloneBin = isUsableCloneBinary(cloneBin);
  const writeSyncImpl = opts.writeSyncImpl ?? fs.writeSync;

  // Verify or create 0o700 user-owned non-symlink inbox AND host-private unmounted same-volume staging root
  const verifiedInboxDir = ensurePrivateUserDir(opts.inboxDir);
  const inboxReal = resolveRealIfPossible(verifiedInboxDir);
  const stagingReal = prepareVerifiedStagingRoot(verifiedInboxDir, opts.stagingDir);

  const batchDir = fs.mkdtempSync(path.join(stagingReal, 'batch-'));
  if (typeof process.getuid === 'function') {
    fs.chmodSync(batchDir, 0o700);
  }

  const drops: VmMembraneDropItem[] = [];
  const rejected: MembraneRejectedItem[] = [];
  const items = Array.isArray(hostPaths) ? hostPaths : [];

  try {
    for (let i = 0; i < items.length; i += 1) {
      const rawPath = items[i]!;
      const displayName = safeDisplayName(rawPath);

      if (i >= maxBatch) {
        rejected.push({
          displayName,
          code: 'BATCH_LIMIT_EXCEEDED',
          reason: `单次最多投喂 ${maxBatch} 项，已跳过多余条目`,
        });
        continue;
      }

      if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
        rejected.push({
          displayName,
          code: 'INVALID_PATH',
          reason: '无效路径（空路径或包含 NUL 字节）',
        });
        continue;
      }

      let expanded = rawPath.trim();
      if (expanded === '~') {
        expanded = homeReal;
      } else if (expanded.startsWith('~/')) {
        expanded = path.join(homeReal, expanded.slice(2));
      }
      if (!path.isAbsolute(expanded)) {
        rejected.push({
          displayName,
          code: 'INVALID_PATH',
          reason: '必须提供绝对路径',
        });
        continue;
      }

      // 1. Strict `lstatSync` BEFORE resolving symlinks — top-level symlinks are unconditionally forbidden
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(expanded);
      } catch {
        rejected.push({
          displayName,
          code: 'NOT_FOUND',
          reason: `文件或文件夹不存在：${displayName}`,
        });
        continue;
      }

      if (lst.isSymbolicLink()) {
        rejected.push({
          displayName,
          code: 'SYMLINK_FORBIDDEN',
          reason: `安全红线：禁止投喂符号链接 "${displayName}"`,
        });
        continue;
      }

      const isDirectory = lst.isDirectory();
      const isFile = lst.isFile();
      if (!isDirectory && !isFile) {
        rejected.push({
          displayName,
          code: 'UNSUPPORTED_FILE_TYPE',
          reason: `仅支持投喂普通文件或文件夹："${displayName}"`,
        });
        continue;
      }

      let realPath: string;
      try {
        realPath = fs.realpathSync(expanded);
      } catch {
        rejected.push({
          displayName,
          code: 'NOT_FOUND',
          reason: `无法解析路径："${displayName}"`,
        });
        continue;
      }

      // 2. Enforce folder-sandbox security redlines + sensitive credential filename interception
      if (isDirectory) {
        if (
          isEqualPath(realPath, inboxReal) ||
          isSameOrDescendant(realPath, inboxReal) ||
          isEqualPath(realPath, stagingReal) ||
          isSameOrDescendant(realPath, stagingReal)
        ) {
          rejected.push({
            displayName,
            code: 'FORBIDDEN_SELF_INBOX',
            reason: '目标目录位于沙盒投喂箱或暂存区内，已拒绝自循环投喂',
          });
          continue;
        }
        if (isSameOrDescendant(inboxReal, realPath) || isSameOrDescendant(stagingReal, realPath)) {
          rejected.push({
            displayName,
            code: 'FORBIDDEN_SELF_INBOX',
            reason: '目标目录包含沙盒投喂箱或暂存区本身，已拒绝自循环投喂',
          });
          continue;
        }
        const dirCheck = validateHostFolderForGrant(realPath, { homeDir: homeReal });
        if (!dirCheck.ok) {
          rejected.push({
            displayName,
            code: dirCheck.code as MembraneRejectionCode,
            reason: dirCheck.reason,
          });
          continue;
        }
        const dirBase = path.basename(realPath).toLowerCase();
        if (FORBIDDEN_NESTED_DIRS.has(dirBase)) {
          rejected.push({
            displayName,
            code: 'FORBIDDEN_SENSITIVE_PATH',
            reason: `安全红线：禁止投喂敏感凭据目录 "${displayName}"`,
          });
          continue;
        }
      } else {
        const fileCheck = validateHostFileRedlines(realPath, homeReal, inboxReal, stagingReal);
        if (!fileCheck.ok) {
          rejected.push({
            displayName,
            code: fileCheck.code,
            reason: fileCheck.reason,
          });
          continue;
        }
      }

      // 3. Stage ONLY inside host-private unmounted `.staging/batch-*` directory
      const baseClean = sanitizeMembraneFileName(path.basename(realPath));
      const stagedPath = path.join(batchDir, `item-${i}-${crypto.randomBytes(4).toString('hex')}`);
      const itemDeadlineMs = nowFn() + maxItemDurationMs;

      let cloneMethod: 'apfs_clone' | 'copy_fallback' = 'copy_fallback';
      let stagedReady = false;
      let hardRejected = false;

      // 4A. Native APFS CoW `clonefile(2)` (`CLONE_NOFOLLOW`) into private staging dir first
      if (hasCloneBin) {
        let cloneExecSucceeded = false;
        try {
          await execFilePromise(cloneBin, [realPath, stagedPath], maxItemDurationMs);
          cloneExecSucceeded = true;
        } catch {
          // Clean up ONLY stagedPath before falling back to bounded copy (e.g. EXDEV cross-volume)
          try {
            fs.rmSync(stagedPath, { recursive: true, force: true });
          } catch {}
          cloneExecSucceeded = false;
        }

        if (cloneExecSucceeded) {
          try {
            if (isDirectory) {
              scrubClonedDirAndMeasure(stagedPath, {
                maxEntries: maxDirectoryEntries,
                maxBytes: maxTotalBytes,
                maxDepth: maxDirectoryDepth,
                deadlineMs: itemDeadlineMs,
                now: nowFn,
                fsOps: opts.scrubFsOps,
              });
            } else {
              const dstSt = (opts.scrubFsOps?.lstatSync ?? fs.lstatSync)(stagedPath);
              if (dstSt.isSymbolicLink() || !dstSt.isFile()) {
                throw makeMembraneError('Cloned item is not a regular file', 'UNSUPPORTED_FILE_TYPE');
              }
              if (dstSt.size > maxTotalBytes) {
                throw makeMembraneError('Cloned file exceeds byte size limit', 'SIZE_LIMIT_EXCEEDED');
              }
              if (typeof process.getuid === 'function') {
                (opts.scrubFsOps?.chmodSync ?? fs.chmodSync)(
                  stagedPath,
                  normalizeSandboxFileMode(dstSt.mode),
                );
              }
            }
            cloneMethod = 'apfs_clone';
            stagedReady = true;
          } catch (err) {
            // Scrub/permission/quota failure on cloned artifact is strictly fail-closed!
            try {
              fs.rmSync(stagedPath, { recursive: true, force: true });
            } catch {}
            const errCode = extractMembraneCode(err) ?? 'INGEST_FAILED';
            rejected.push({
              displayName,
              code: errCode,
              reason:
                errCode === 'SIZE_LIMIT_EXCEEDED'
                  ? `条目超过安全扫描配额，为防止敏感文件漏检已拒绝投喂：${displayName}`
                  : `沙盒清洗失败（已 fail-closed 拦截）：${err instanceof Error ? err.message : String(err)}`,
            });
            hardRejected = true;
          }
        }
      }

      if (hardRejected) {
        continue;
      }

      // 4B. Bounded short-write-safe non-symlink fallback copy into private staging dir
      if (!stagedReady) {
        cloneMethod = 'copy_fallback';
        const budget: CopyBudget = {
          remainingBytes: maxTotalBytes,
          entries: 0,
          maxEntries: maxDirectoryEntries,
          maxDepth: maxDirectoryDepth,
          deadlineMs: itemDeadlineMs,
          now: nowFn,
          writeSyncImpl,
        };
        try {
          if (isDirectory) {
            copyDirectorySafeBounded(realPath, stagedPath, budget);
          } else {
            copyRegularFileSafeBounded(realPath, stagedPath, budget);
          }
          stagedReady = true;
        } catch (err) {
          try {
            fs.rmSync(stagedPath, { recursive: true, force: true });
          } catch {}
          const errCode = extractMembraneCode(err) ?? 'INGEST_FAILED';
          rejected.push({
            displayName,
            code: errCode,
            reason:
              errCode === 'SIZE_LIMIT_EXCEEDED'
                ? `安全拷贝超出配额限制 (${Math.round(maxTotalBytes / (1024 * 1024))} MiB)：${displayName}`
                : `投喂失败：${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
      }

      // 5. Mandatory read-only post-scrub verification pass BEFORE atomic publication into inboxDir
      let verifiedSizeBytes = 0;
      try {
        verifiedSizeBytes = verifyStagedArtifactClean(stagedPath, {
          expectedIsDirectory: isDirectory,
          maxEntries: maxDirectoryEntries,
          maxBytes: maxTotalBytes,
          maxDepth: maxDirectoryDepth,
          deadlineMs: itemDeadlineMs,
          now: nowFn,
          fsOps: opts.scrubFsOps,
        });
      } catch (err) {
        try {
          fs.rmSync(stagedPath, { recursive: true, force: true });
        } catch {}
        const errCode = extractMembraneCode(err) ?? 'INGEST_FAILED';
        rejected.push({
          displayName,
          code: errCode,
          reason: `发布前安全复核失败（已拦截）：${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      // 6. Atomic non-overwriting publish from private staging into verifiedInboxDir
      let finalName: string;
      try {
        finalName = await publishStagedItemAtomically(
          stagedPath,
          verifiedInboxDir,
          stagingReal,
          baseClean,
          isDirectory,
        );
      } catch (err) {
        // NEVER touch verifiedInboxDir on publish failure; clean ONLY stagedPath!
        try {
          fs.rmSync(stagedPath, { recursive: true, force: true });
        } catch {}
        const errCode = extractMembraneCode(err) ?? 'INGEST_FAILED';
        rejected.push({
          displayName,
          code: errCode,
          reason: `原子发布失败：${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      drops.push({
        id: `drop_${crypto.randomUUID().slice(0, 8)}`,
        fileName: finalName,
        guestPath: `${inboxGuestRoot}/${finalName}`,
        isDirectory,
        sizeBytes: verifiedSizeBytes,
        cloneMethod,
        status: 'pending',
        droppedAt: nowFn(),
      });
    }
  } finally {
    // Cleanup touches ONLY our private staging batch directory, NEVER pre-existing inbox entries.
    try {
      fs.rmSync(batchDir, { recursive: true, force: true });
    } catch {}
  }

  return {
    inboxMountName,
    inboxGuestRoot,
    drops,
    rejected,
  };
}
