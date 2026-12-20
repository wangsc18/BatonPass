/**
 * Permeable File Membrane — APFS Copy-on-Write Sandbox Drop Ingestor (#237 Wave 3).
 *
 * Security invariants:
 * - 100% human-initiated on the host (drag-and-drop onto glass or native open dialog); ZERO MCP write exposure.
 * - Host originals are 100% read-only and NEVER mutated.
 * - Enforces `folder-sandbox` redlines (blocks system roots, other users' homes, `$HOME` root dir,
 *   `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/Library/Keychains`, Chrome/BatonPass profiles, etc.) PLUS
 *   `isSensitiveHandoffFilename` credential file interception (`.env*`, `*.pem`, `*.key`, `id_rsa*`,
 *   `*.kdbx`, `*.p12`, `*.pfx`, `.npmrc`, etc.).
 * - Rejects top-level symlinks via `lstatSync`, uses `batonpass-clone` (`clonefile(2)` `CLONE_NOFOLLOW`),
 *   and falls back safely to a bounded (`<= 256 MiB`) non-symlink-following copy on `EXDEV` or missing binary.
 * - Scrubs any nested sensitive credential files & symlinks from cloned directories INSIDE `inboxDir` only.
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
const MAX_SCRUB_AND_MEASURE_ENTRIES = 8_000;
const MAX_SAFE_FILENAME_CHARS = 96;
const SAFE_VM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const IS_CASE_INSENSITIVE_FS = process.platform === 'darwin';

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

export interface MembraneIngestOptions {
  /** Dedicated private `0o700` host inbox directory (e.g. `<vmDir>/membrane-inbox`). */
  inboxDir: string;
  /** Optional path to native `batonpass-clone` binary (`clonefile(2)` `CLONE_NOFOLLOW`). */
  cloneBinaryPath?: string;
  /** VirtioFS mount name inside Guest macOS (defaults to `BatonPass Inbox`). */
  mountName?: string;
  /** Override `$HOME` directory (primarily for deterministic unit tests). */
  homeDir?: string;
  /** Max items accepted per batch (default `12`). */
  maxBatchItems?: number;
  /** Max byte size per item for fallback recursive copy (default `256 MiB`). */
  maxFallbackCopyBytes?: number;
  /** Max nested directory entries scanned during security scrub / fallback copy (default `8000`, fail-closed). */
  maxDirectoryEntries?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
}

export interface MembraneIngestResult {
  inboxMountName: string;
  inboxGuestRoot: string;
  drops: VmMembraneDropItem[];
  rejected: MembraneRejectedItem[];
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

function resolveUniqueDestinationName(inboxDir: string, sanitizedName: string): string {
  const existsInInbox = (candidate: string): boolean => {
    try {
      fs.lstatSync(path.join(inboxDir, candidate));
      return true;
    } catch {
      return false;
    }
  };
  if (!existsInInbox(sanitizedName)) {
    return sanitizedName;
  }
  const ext = path.extname(sanitizedName);
  const hasExt = ext.length > 0 && ext.length <= 16 && ext.length < sanitizedName.length;
  const stem = hasExt ? sanitizedName.slice(0, -ext.length) : sanitizedName;
  const suffixExt = hasExt ? ext : '';

  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `${stem}-${i}${suffixExt}`;
    if (!existsInInbox(candidate)) {
      return candidate;
    }
  }
  return `${stem}-${crypto.randomBytes(3).toString('hex')}${suffixExt}`;
}

function validateHostFileRedlines(
  realPath: string,
  homeReal: string,
  inboxReal: string,
): { ok: true } | { ok: false; code: MembraneRejectionCode; reason: string } {
  if (isEqualPath(realPath, inboxReal) || isSameOrDescendant(realPath, inboxReal)) {
    return {
      ok: false,
      code: 'FORBIDDEN_SELF_INBOX',
      reason: '目标文件已位于沙盒投喂箱内，无需重复投喂',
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
 * Copies a single regular file using `O_NOFOLLOW` without mutating the source, enforcing `maxBytes`.
 */
function copyRegularFileSafeBounded(
  srcFile: string,
  dstFile: string,
  budget: { remaining: number },
): number {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const srcFd = fs.openSync(srcFile, openFlags);
  try {
    const st = fs.fstatSync(srcFd);
    if (!st.isFile()) {
      throw Object.assign(new Error('Source is not a regular file'), { membraneCode: 'UNSUPPORTED_FILE_TYPE' });
    }
    if (st.size > budget.remaining) {
      throw Object.assign(new Error('Item exceeds 256 MiB fallback copy limit'), {
        membraneCode: 'SIZE_LIMIT_EXCEEDED',
      });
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
        copied += n;
        if (copied > budget.remaining) {
          throw Object.assign(new Error('Item grew past 256 MiB fallback copy limit'), {
            membraneCode: 'SIZE_LIMIT_EXCEEDED',
          });
        }
        fs.writeSync(dstFd, buf, 0, n);
      }
      if (typeof process.getuid === 'function') {
        fs.fchmodSync(dstFd, sandboxMode);
      }
      budget.remaining -= copied;
      return copied;
    } finally {
      fs.closeSync(dstFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
}

/**
 * Safe recursive copy fallback: strictly uses `lstatSync`, NEVER follows symlinks (skips symlinks,
 * sensitive credential filenames, and special files), and enforces a cumulative byte cap.
 */
function copyDirectorySafeBounded(
  srcDir: string,
  dstDir: string,
  budget: { remaining: number; entries: number; maxEntries: number },
  relPrefix = '',
): number {
  const srcStat = fs.lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw Object.assign(new Error('Source must be a non-symlink directory'), {
      membraneCode: 'SYMLINK_FORBIDDEN',
    });
  }
  fs.mkdirSync(dstDir, { recursive: false, mode: 0o700 });
  if (typeof process.getuid === 'function') {
    fs.chmodSync(dstDir, 0o700);
  }
  let totalCopied = 0;

  const entries = fs.readdirSync(srcDir);
  for (const name of entries) {
    budget.entries += 1;
    if (budget.entries > budget.maxEntries) {
      throw Object.assign(new Error('Directory exceeds entry limit for fallback copy'), {
        membraneCode: 'SIZE_LIMIT_EXCEEDED',
      });
    }
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    const srcChild = path.join(srcDir, name);
    const dstChild = path.join(dstDir, name);

    let st: fs.Stats;
    try {
      st = fs.lstatSync(srcChild);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      // Never follow or leak host symlinks into VM sandbox inbox
      continue;
    }
    if (st.isDirectory()) {
      const lower = name.toLowerCase();
      if (lower === '.ssh' || lower === '.gnupg' || lower === '.aws' || lower === 'secrets') {
        continue;
      }
      totalCopied += copyDirectorySafeBounded(srcChild, dstChild, budget, relPath);
    } else if (st.isFile()) {
      if (isSensitiveHandoffFilename(relPath)) {
        continue;
      }
      totalCopied += copyRegularFileSafeBounded(srcChild, dstChild, budget);
    }
  }
  return totalCopied;
}

/**
 * Post-clone defense-in-depth scrub on the SANDBOX COPY inside `inboxDir` (NEVER touches host original):
 * removes any nested symlinks or sensitive credential files (`.env*`, `*.pem`, `id_rsa*`, etc.) and measures size.
 * Fails closed (`SIZE_LIMIT_EXCEEDED`) if directory entries exceed `maxEntries` so unscrubbed secrets can never remain.
 */
function scrubClonedDirAndMeasure(rootCopyDir: string, maxEntries = MAX_SCRUB_AND_MEASURE_ENTRIES): number {
  let totalBytes = 0;
  let visited = 0;

  // Ensure cloned directory root is user-only 0o700 (writable by Guest VirtioFS, private on host; never mutates source inode)
  if (typeof process.getuid === 'function') {
    try {
      const rootSt = fs.lstatSync(rootCopyDir);
      if (!rootSt.isSymbolicLink() && rootSt.isDirectory()) {
        fs.chmodSync(rootCopyDir, 0o700);
      }
    } catch {}
  }

  const walk = (absDir: string, relPrefix: string) => {
    let entries: string[];
    try {
      entries = fs.readdirSync(absDir);
    } catch {
      return;
    }
    for (const name of entries) {
      visited += 1;
      if (visited > maxEntries) {
        throw Object.assign(
          new Error(`Directory exceeds ${maxEntries}-entry limit for sandbox security scrub`),
          { membraneCode: 'SIZE_LIMIT_EXCEEDED' },
        );
      }
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absChild);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          fs.unlinkSync(absChild);
        } catch {}
        continue;
      }
      if (st.isDirectory()) {
        const lower = name.toLowerCase();
        if (lower === '.ssh' || lower === '.gnupg' || lower === '.aws' || lower === 'secrets') {
          try {
            fs.rmSync(absChild, { recursive: true, force: true });
          } catch {}
          continue;
        }
        if (typeof process.getuid === 'function') {
          try {
            fs.chmodSync(absChild, 0o700);
          } catch {}
        }
        walk(absChild, relChild);
      } else if (st.isFile()) {
        if (isSensitiveHandoffFilename(relChild)) {
          try {
            fs.unlinkSync(absChild);
          } catch {}
          continue;
        }
        if (typeof process.getuid === 'function') {
          try {
            fs.chmodSync(absChild, normalizeSandboxFileMode(st.mode));
          } catch {}
        }
        totalBytes += st.size;
      }
    }
  };

  walk(rootCopyDir, '');
  return totalBytes;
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

/**
 * Ingests up to 12 human-selected/dropped host paths into the VM's private `0o700` Permeable Membrane
 * inbox using APFS CoW `clonefile(2)` (`CLONE_NOFOLLOW`), with bounded non-symlink fallback copy.
 *
 * Host originals remain 100% read-only; returned `VmMembraneDropItem[]` NEVER includes `hostPath`.
 */
export async function ingestHostPathsIntoMembraneInbox(
  hostPaths: readonly string[],
  opts: MembraneIngestOptions,
): Promise<MembraneIngestResult> {
  const inboxMountName = opts.mountName?.trim() || MEMBRANE_INBOX_MOUNT_NAME;
  const inboxGuestRoot = `${GUEST_SHARED_FILES_ROOT}/${inboxMountName}`;
  const maxBatch = Math.max(1, Math.min(MAX_MEMBRANE_DROPS_PER_BATCH, Math.floor(opts.maxBatchItems ?? MAX_MEMBRANE_DROPS_PER_BATCH)));
  const maxFallbackBytes = Math.max(
    1024,
    Math.floor(opts.maxFallbackCopyBytes ?? MAX_MEMBRANE_FALLBACK_COPY_BYTES),
  );
  const maxDirectoryEntries = Math.max(
    1,
    Math.floor(opts.maxDirectoryEntries ?? MAX_SCRUB_AND_MEASURE_ENTRIES),
  );
  const nowFn = opts.now ?? (() => Date.now());
  const homeReal = resolveRealIfPossible(opts.homeDir ?? os.homedir());
  const cloneBin = path.resolve(opts.cloneBinaryPath ?? defaultCloneBinaryPath());
  const hasCloneBin = isUsableCloneBinary(cloneBin);

  // Verify or create 0o700 user-owned non-symlink inbox directory (fail-closed on symlink / broad perms)
  const verifiedInboxDir = ensurePrivateUserDir(opts.inboxDir);
  const inboxReal = resolveRealIfPossible(verifiedInboxDir);

  const drops: VmMembraneDropItem[] = [];
  const rejected: MembraneRejectedItem[] = [];
  const items = Array.isArray(hostPaths) ? hostPaths : [];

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
      if (isEqualPath(realPath, inboxReal) || isSameOrDescendant(realPath, inboxReal)) {
        rejected.push({
          displayName,
          code: 'FORBIDDEN_SELF_INBOX',
          reason: '目标目录位于沙盒投喂箱内，已拒绝自循环投喂',
        });
        continue;
      }
      if (isSameOrDescendant(inboxReal, realPath)) {
        rejected.push({
          displayName,
          code: 'FORBIDDEN_SELF_INBOX',
          reason: '目标目录包含沙盒投喂箱本身，已拒绝自循环投喂',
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
      if (dirBase === '.ssh' || dirBase === '.gnupg' || dirBase === '.aws' || dirBase === 'secrets') {
        rejected.push({
          displayName,
          code: 'FORBIDDEN_SENSITIVE_PATH',
          reason: `安全红线：禁止投喂敏感凭据目录 "${displayName}"`,
        });
        continue;
      }
    } else {
      const fileCheck = validateHostFileRedlines(realPath, homeReal, inboxReal);
      if (!fileCheck.ok) {
        rejected.push({
          displayName,
          code: fileCheck.code,
          reason: fileCheck.reason,
        });
        continue;
      }
    }

    // 3. Conflict-safe target filename inside verified 0o700 inboxDir
    const baseClean = sanitizeMembraneFileName(path.basename(realPath));
    const finalName = resolveUniqueDestinationName(verifiedInboxDir, baseClean);
    const dstPath = path.join(verifiedInboxDir, finalName);

    // 4. Native APFS CoW `clonefile(2)` (`CLONE_NOFOLLOW`) first; bounded non-symlink fallback copy on EXDEV / missing binary
    let cloneMethod: 'apfs_clone' | 'copy_fallback' = 'copy_fallback';
    let sizeBytes = 0;
    let clonedOk = false;
    let hardRejected = false;

    if (hasCloneBin) {
      try {
        await execFilePromise(cloneBin, [realPath, dstPath], 30_000);
        cloneMethod = 'apfs_clone';
        clonedOk = true;
        if (isDirectory) {
          sizeBytes = scrubClonedDirAndMeasure(dstPath, maxDirectoryEntries);
        } else {
          const dstSt = fs.lstatSync(dstPath);
          if (!dstSt.isSymbolicLink() && dstSt.isFile() && typeof process.getuid === 'function') {
            fs.chmodSync(dstPath, normalizeSandboxFileMode(dstSt.mode));
          }
          sizeBytes = dstSt.size;
        }
      } catch (err) {
        // Clean up any partial destination before handling fail-closed rejection or fallback copy
        try {
          fs.rmSync(dstPath, { recursive: true, force: true });
        } catch {}
        clonedOk = false;
        const errCode =
          err && typeof err === 'object' && 'membraneCode' in err
            ? String((err as { membraneCode: string }).membraneCode) as MembraneRejectionCode
            : null;
        if (errCode === 'SIZE_LIMIT_EXCEEDED') {
          rejected.push({
            displayName,
            code: 'SIZE_LIMIT_EXCEEDED',
            reason: `目录条目超过安全扫描上限 (${maxDirectoryEntries} 项)，为防止敏感文件漏检已拒绝投喂：${displayName}`,
          });
          hardRejected = true;
        }
      }
    }

    if (hardRejected) {
      continue;
    }

    if (!clonedOk) {
      cloneMethod = 'copy_fallback';
      const budget = { remaining: maxFallbackBytes, entries: 0, maxEntries: maxDirectoryEntries };
      try {
        if (isDirectory) {
          sizeBytes = copyDirectorySafeBounded(realPath, dstPath, budget);
        } else {
          sizeBytes = copyRegularFileSafeBounded(realPath, dstPath, budget);
        }
      } catch (err) {
        try {
          fs.rmSync(dstPath, { recursive: true, force: true });
        } catch {}
        const errCode =
          err && typeof err === 'object' && 'membraneCode' in err
            ? String((err as { membraneCode: string }).membraneCode) as MembraneRejectionCode
            : 'INGEST_FAILED';
        rejected.push({
          displayName,
          code: errCode,
          reason:
            errCode === 'SIZE_LIMIT_EXCEEDED'
              ? `跨卷安全拷贝超出上限 (${Math.round(maxFallbackBytes / (1024 * 1024))} MiB)：${displayName}`
              : `投喂失败：${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
    }

    drops.push({
      id: `drop_${crypto.randomUUID().slice(0, 8)}`,
      fileName: finalName,
      guestPath: `${inboxGuestRoot}/${finalName}`,
      isDirectory,
      sizeBytes,
      cloneMethod,
      status: 'pending',
      droppedAt: nowFn(),
    });
  }

  return {
    inboxMountName,
    inboxGuestRoot,
    drops,
    rejected,
  };
}
