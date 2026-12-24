import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActiveVmFolderShare,
  FolderAccessMode,
  SharedFolderGrant,
} from '@batonpass/protocol';
import {
  DEFAULT_USER_STATE_DIR,
  ensurePrivateUserDir,
} from './live-state.js';

export const DEFAULT_VM_FOLDERS_PATH = path.join(DEFAULT_USER_STATE_DIR, 'vm-folders.json');

/**
 * M0-5: System-reserved VirtioFS share mount names that user-shared directories MUST NEVER
 * collide with, overwrite, or displace (`BatonPass Inbox` & `BatonPass Tools`).
 */
export const RESERVED_SYSTEM_MOUNT_NAMES = [
  'BatonPass Inbox',
  'BatonPass Tools',
] as const;

const RESERVED_SYSTEM_MOUNT_NAMES_LOWER = new Set<string>(
  RESERVED_SYSTEM_MOUNT_NAMES.map((n) => n.toLowerCase()),
);

/**
 * Returns `true` if `name` collides with a reserved BatonPass system mount name
 * (`BatonPass Inbox` / `BatonPass Tools`), checked case-insensitively both before and after
 * `sanitizeMountName(...)`.
 */
export function isReservedSystemMountName(name: string): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (RESERVED_SYSTEM_MOUNT_NAMES_LOWER.has(trimmed.toLowerCase())) {
    return true;
  }
  const sanitized = sanitizeMountName(trimmed);
  return RESERVED_SYSTEM_MOUNT_NAMES_LOWER.has(sanitized.toLowerCase());
}

function createReservedMountNameError(offendingName: string): Error {
  return Object.assign(
    new Error(
      `挂载名 "${offendingName}" 为系统保留名称（${RESERVED_SYSTEM_MOUNT_NAMES.join('、')}），请将目录改名或指定其他挂载名后再共享`,
    ),
    { code: 'RESERVED_MOUNT_NAME' },
  );
}

const MAX_FOLDERS_FILE_BYTES = 256 * 1024;
const IS_CASE_INSENSITIVE_FS = process.platform === 'darwin';

/** System directories blocked at root AND all descendants (outside user `$HOME`). */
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

/** Relative paths under `$HOME` whose exact path, descendants, AND ancestors are hard-blocked. */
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

export type FolderValidationResult =
  | {
      ok: true;
      canonicalPath: string;
      suggestedMountName: string;
    }
  | {
      ok: false;
      code:
        | 'INVALID_PATH'
        | 'NOT_FOUND'
        | 'NOT_DIRECTORY'
        | 'FORBIDDEN_SYSTEM_PATH'
        | 'FORBIDDEN_HOME_ROOT'
        | 'FORBIDDEN_SENSITIVE_PATH'
        | 'FORBIDDEN_CONTAINS_SENSITIVE';
      reason: string;
    };

export interface ValidateFolderOptions {
  /** Override `$HOME` directory (primarily for deterministic unit testing). */
  homeDir?: string;
  /** Existing mount names to avoid collisions when suggesting `mountName`. */
  existingMountNames?: Iterable<string>;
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

function isStrictAncestor(candidate: string, descendant: string): boolean {
  const c = normCmp(candidate);
  const d = normCmp(descendant);
  if (c === d) return false;
  if (c === '/') return true;
  return d.startsWith(`${c}/`);
}

function resolveRealIfPossible(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Generates a safe, unique VirtioFS `VZMultipleDirectoryShare` mount name:
 * - No `/`, `\`, `:`, NUL, control characters, `.` / `..`, or leading dots.
 * - Bounded to 64 chars and deduplicated case-insensitively against `existingNames`.
 */
export function sanitizeMountName(
  rawName: string,
  existingNames?: Iterable<string>,
): string {
  let base = (rawName ?? '')
    .replace(/[\x00-\x1f\x7f/\\:]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!base || base === '.' || base === '..') {
    base = 'shared';
  }
  if (base.length > 56) {
    base = base.slice(0, 56).trim();
  }

  const usedLower = new Set<string>();
  if (existingNames) {
    for (const n of existingNames) {
      usedLower.add(n.toLowerCase());
    }
  }

  if (!usedLower.has(base.toLowerCase())) {
    return base;
  }
  for (let i = 2; i < 10000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Validates whether a host directory is safe to share into the isolated macOS VM:
 * - Resolves symlinks via `realpathSync` (defeats symlink escape to `~/.ssh`, `/etc`, `/`, etc.).
 * - Verifies the path exists and is a real directory.
 * - Hard-blocks `/`, `/Volumes` itself, system directories (`/System`, `/Library`, `/Applications`,
 *   `/private`, `/etc`, `/var`, `/usr`, `/bin`, `/sbin`, `/dev`, `/cores`, `/opt`), other users' homes,
 *   `$HOME` root, and all sensitive subtrees (exact, descendants, AND ancestors containing them).
 */
export function validateHostFolderForGrant(
  rawPath: string,
  opts: ValidateFolderOptions = {},
): FolderValidationResult {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      reason: '目录路径无效（空路径或包含非法字符）',
    };
  }

  const rawHome = opts.homeDir ?? os.homedir();
  const homeReal = resolveRealIfPossible(rawHome);

  let expanded = rawPath.trim();
  if (expanded === '~') {
    expanded = homeReal;
  } else if (expanded.startsWith('~/')) {
    expanded = path.join(homeReal, expanded.slice(2));
  }
  if (!path.isAbsolute(expanded)) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      reason: `必须提供绝对路径：${rawPath}`,
    };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(expanded);
  } catch {
    return {
      ok: false,
      code: 'NOT_FOUND',
      reason: `目录不存在或符号链接无效：${rawPath}`,
    };
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(realPath);
  } catch {
    return {
      ok: false,
      code: 'NOT_FOUND',
      reason: `无法访问目录：${realPath}`,
    };
  }
  if (!st.isDirectory()) {
    return {
      ok: false,
      code: 'NOT_DIRECTORY',
      reason: `目标不是文件夹：${realPath}`,
    };
  }

  // 1. Block root `/` and `/Volumes` itself
  if (isEqualPath(realPath, '/') || isEqualPath(realPath, '/Volumes')) {
    return {
      ok: false,
      code: 'FORBIDDEN_SYSTEM_PATH',
      reason: `安全红线：禁止共享根目录或挂载根 "${realPath}"`,
    };
  }

  // 2. Block `$HOME` root itself
  if (isEqualPath(realPath, homeReal)) {
    return {
      ok: false,
      code: 'FORBIDDEN_HOME_ROOT',
      reason: `安全红线：禁止共享用户主目录 "${homeReal}"，请仅选择具体工作子目录`,
    };
  }

  const underHome = isSameOrDescendant(realPath, homeReal);

  // 3. Block system trees & other users' homes when outside user `$HOME`
  if (!underHome) {
    for (const sysRoot of BLOCKED_SYSTEM_TREES) {
      const sysReal = resolveRealIfPossible(sysRoot);
      if (isSameOrDescendant(realPath, sysRoot) || isSameOrDescendant(realPath, sysReal)) {
        return {
          ok: false,
          code: 'FORBIDDEN_SYSTEM_PATH',
          reason: `安全红线：禁止共享系统目录 "${sysRoot}" 及其子目录`,
        };
      }
    }
    if (isEqualPath(realPath, '/Users') || isSameOrDescendant(realPath, '/Users')) {
      return {
        ok: false,
        code: 'FORBIDDEN_SYSTEM_PATH',
        reason: `安全红线：禁止共享其他用户目录或 /Users 目录 "${realPath}"`,
      };
    }
  }

  // 4. Block sensitive home subtrees (exact, descendant, OR any ancestor that would expose them!)
  for (const rel of SENSITIVE_HOME_REL_PATHS) {
    const absSensitive = path.join(homeReal, rel);
    const sensitiveReal = resolveRealIfPossible(absSensitive);

    for (const target of [absSensitive, sensitiveReal]) {
      if (isSameOrDescendant(realPath, target)) {
        return {
          ok: false,
          code: 'FORBIDDEN_SENSITIVE_PATH',
          reason: `安全红线：禁止共享敏感目录 "~/${rel}" 及其子目录`,
        };
      }
      if (isStrictAncestor(realPath, target)) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTAINS_SENSITIVE',
          reason: `安全红线：所选目录 "${realPath}" 包含敏感子树 "~/${rel}"，请仅共享具体项目子目录`,
        };
      }
    }
  }

  const suggestedMountName = sanitizeMountName(
    path.basename(realPath),
    opts.existingMountNames,
  );
  return {
    ok: true,
    canonicalPath: realPath,
    suggestedMountName,
  };
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === code);
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

export interface FolderGrantStoreOptions {
  storePath?: string;
  homeDir?: string;
}

/**
 * Persisted store (`~/.batonpass/vm-folders.json`, `0o600` + `O_NOFOLLOW` atomic write)
 * managing human-authorized host folders shared into the isolated macOS VM.
 * Re-validates every active folder against security redlines and symlink-swap attacks
 * on every `toActiveVmShares()` call.
 */
export class FolderGrantStore {
  private readonly storePath: string;
  private readonly homeDir: string;
  private grants: SharedFolderGrant[] = [];

  constructor(opts: FolderGrantStoreOptions = {}) {
    this.storePath = path.resolve(opts.storePath ?? DEFAULT_VM_FOLDERS_PATH);
    this.homeDir = opts.homeDir ?? os.homedir();
    this.grants = this.loadFromDisk();
  }

  getStorePath(): string {
    return this.storePath;
  }

  list(): SharedFolderGrant[] {
    return this.grants.map((g) => ({ ...g }));
  }

  get(id: string): SharedFolderGrant | null {
    const found = this.grants.find((g) => g.id === id);
    return found ? { ...found } : null;
  }

  add(
    rawHostPath: string,
    mode: FolderAccessMode = 'ro',
    opts?: { mountName?: string },
  ): SharedFolderGrant {
    if (mode !== 'ro' && mode !== 'rw') {
      throw new Error(`Invalid folder access mode "${String(mode)}"; expected "ro" or "rw"`);
    }
    const existingNames = this.grants.map((g) => g.mountName);
    const check = validateHostFolderForGrant(rawHostPath, {
      homeDir: this.homeDir,
      existingMountNames: existingNames,
    });
    if (!check.ok) {
      throw new Error(check.reason);
    }

    // M0-5: refuse user folders or explicit mountNames colliding with reserved system shares
    const explicitMountName = opts?.mountName;
    if (explicitMountName !== undefined) {
      if (isReservedSystemMountName(explicitMountName)) {
        throw createReservedMountNameError(explicitMountName);
      }
    } else {
      const rawBasename = path.basename(check.canonicalPath);
      if (
        isReservedSystemMountName(rawBasename) ||
        isReservedSystemMountName(check.suggestedMountName)
      ) {
        throw createReservedMountNameError(rawBasename);
      }
    }

    // If the exact canonical directory is already registered, update its mode & enable it cleanly
    const existing = this.grants.find((g) => isEqualPath(g.hostPath, check.canonicalPath));
    if (existing) {
      if (explicitMountName !== undefined) {
        const otherNames = this.grants
          .filter((g) => g.id !== existing.id)
          .map((g) => g.mountName);
        const sanitized = sanitizeMountName(explicitMountName, [
          ...otherNames,
          ...RESERVED_SYSTEM_MOUNT_NAMES,
        ]);
        if (isReservedSystemMountName(sanitized)) {
          throw createReservedMountNameError(explicitMountName);
        }
        existing.mountName = sanitized;
      } else if (isReservedSystemMountName(existing.mountName)) {
        throw createReservedMountNameError(existing.mountName);
      }
      existing.mode = mode;
      existing.enabled = true;
      this.saveToDisk();
      return { ...existing };
    }

    const chosenMountName =
      explicitMountName !== undefined
        ? sanitizeMountName(explicitMountName, [
            ...existingNames,
            ...RESERVED_SYSTEM_MOUNT_NAMES,
          ])
        : check.suggestedMountName;
    if (isReservedSystemMountName(chosenMountName)) {
      throw createReservedMountNameError(explicitMountName ?? path.basename(check.canonicalPath));
    }

    const grant: SharedFolderGrant = {
      id: `fld_${crypto.randomBytes(6).toString('hex')}`,
      hostPath: check.canonicalPath,
      mountName: chosenMountName,
      mode,
      enabled: true,
      addedAt: Date.now(),
      lastSnapshotId: null,
      lastSnapshotAt: null,
    };
    this.grants.push(grant);
    this.saveToDisk();
    return { ...grant };
  }

  /** Alias for `add(...)` supporting explicit `mountName` validation (M0-5). */
  addGrant(
    rawHostPath: string,
    mode: FolderAccessMode = 'ro',
    opts?: { mountName?: string },
  ): SharedFolderGrant {
    return this.add(rawHostPath, mode, opts);
  }

  /**
   * Updates an existing folder grant's `mode`, `enabled`, and/or `mountName` atomically (M0-5).
   * Strictly rejects reserved system mount names (`BatonPass Inbox`, `BatonPass Tools`).
   */
  updateGrant(
    id: string,
    patch: { mode?: FolderAccessMode; enabled?: boolean; mountName?: string },
  ): SharedFolderGrant {
    const found = this.grants.find((g) => g.id === id);
    if (!found) {
      throw new Error(`Shared folder grant not found: "${id}"`);
    }
    if (patch.mode !== undefined && patch.mode !== 'ro' && patch.mode !== 'rw') {
      throw new Error(`Invalid folder access mode "${String(patch.mode)}"; expected "ro" or "rw"`);
    }

    let nextMountName = found.mountName;
    if (patch.mountName !== undefined) {
      if (isReservedSystemMountName(patch.mountName)) {
        throw createReservedMountNameError(patch.mountName);
      }
      const otherNames = this.grants
        .filter((g) => g.id !== found.id)
        .map((g) => g.mountName);
      nextMountName = sanitizeMountName(patch.mountName, [
        ...otherNames,
        ...RESERVED_SYSTEM_MOUNT_NAMES,
      ]);
      if (isReservedSystemMountName(nextMountName)) {
        throw createReservedMountNameError(patch.mountName);
      }
    }

    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : found.enabled;
    if (nextEnabled) {
      if (isReservedSystemMountName(nextMountName)) {
        throw createReservedMountNameError(nextMountName);
      }
      const check = validateHostFolderForGrant(found.hostPath, { homeDir: this.homeDir });
      if (!check.ok) {
        throw new Error(check.reason);
      }
    }

    found.mountName = nextMountName;
    if (patch.mode !== undefined) {
      found.mode = patch.mode;
    }
    found.enabled = nextEnabled;
    this.saveToDisk();
    return { ...found };
  }

  setMode(id: string, mode: FolderAccessMode): SharedFolderGrant {
    if (mode !== 'ro' && mode !== 'rw') {
      throw new Error(`Invalid folder access mode "${String(mode)}"; expected "ro" or "rw"`);
    }
    const found = this.grants.find((g) => g.id === id);
    if (!found) {
      throw new Error(`Shared folder grant not found: "${id}"`);
    }
    found.mode = mode;
    this.saveToDisk();
    return { ...found };
  }

  setEnabled(id: string, enabled: boolean): SharedFolderGrant {
    const found = this.grants.find((g) => g.id === id);
    if (!found) {
      throw new Error(`Shared folder grant not found: "${id}"`);
    }
    if (enabled) {
      if (isReservedSystemMountName(found.mountName)) {
        throw createReservedMountNameError(found.mountName);
      }
      // Re-validate before re-enabling
      const check = validateHostFolderForGrant(found.hostPath, { homeDir: this.homeDir });
      if (!check.ok) {
        throw new Error(check.reason);
      }
    }
    found.enabled = Boolean(enabled);
    this.saveToDisk();
    return { ...found };
  }

  recordSnapshot(
    id: string,
    snapshotId: string | null,
    createdAt: number | null = snapshotId ? Date.now() : null,
  ): SharedFolderGrant {
    const found = this.grants.find((g) => g.id === id);
    if (!found) {
      throw new Error(`Shared folder grant not found: "${id}"`);
    }
    found.lastSnapshotId = snapshotId;
    found.lastSnapshotAt = createdAt;
    this.saveToDisk();
    return { ...found };
  }

  remove(id: string): boolean {
    const idx = this.grants.findIndex((g) => g.id === id);
    if (idx === -1) return false;
    this.grants.splice(idx, 1);
    this.saveToDisk();
    return true;
  }

  /**
   * Produces the active list of VirtioFS shares for `batonpass-vmhost` `vm.set_folders`.
   * Re-runs full security redline + post-grant symlink-swap checks on EVERY call so a
   * tampered/disappeared/symlink-replaced path is NEVER mounted into the VM.
   */
  toActiveVmShares(): ActiveVmFolderShare[] {
    const shares: ActiveVmFolderShare[] = [];
    const usedNames = new Set<string>(RESERVED_SYSTEM_MOUNT_NAMES_LOWER);

    for (const g of this.grants) {
      if (!g.enabled) continue;
      // M0-5: never let a legacy persisted grant displace reserved system shares
      if (isReservedSystemMountName(g.mountName)) continue;
      // Reject post-grant symlink swap on the stored hostPath itself
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(g.hostPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;

      const check = validateHostFolderForGrant(g.hostPath, { homeDir: this.homeDir });
      if (!check.ok || !isEqualPath(check.canonicalPath, g.hostPath)) continue;

      const safeName = sanitizeMountName(g.mountName, usedNames);
      if (isReservedSystemMountName(safeName)) continue;
      usedNames.add(safeName.toLowerCase());
      shares.push({
        mountName: safeName,
        hostPath: check.canonicalPath,
        readOnly: g.mode === 'ro',
      });
    }
    return shares;
  }

  private loadFromDisk(): SharedFolderGrant[] {
    const parentDir = path.dirname(this.storePath);
    try {
      const parentSt = fs.lstatSync(parentDir);
      if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
        throw new Error(`Refusing unsafe folder store parent directory: ${parentDir}`);
      }
      const uid = currentUid();
      if (uid !== null && (parentSt.uid !== uid || (parentSt.mode & 0o077) !== 0)) {
        throw new Error(`Refusing folder store directory with unsafe ownership/mode: ${parentDir}`);
      }
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return [];
      throw err;
    }

    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(this.storePath);
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return [];
      throw err;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Refusing symlink or non-regular folder store file: ${this.storePath}`);
    }

    let fd: number | null = null;
    let rawText: string;
    try {
      fd = fs.openSync(this.storePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_FOLDERS_FILE_BYTES) {
        throw new Error(`Invalid or oversized folder store file: ${this.storePath}`);
      }
      const uid = currentUid();
      if (uid !== null && st.uid !== uid) {
        throw new Error(`Folder store file not owned by current user: ${this.storePath}`);
      }
      if (uid !== null && (st.mode & 0o077) !== 0) {
        throw new Error(
          `Refusing folder store file "${this.storePath}" with overly broad permissions; expected 0600`,
        );
      }
      rawText = fs.readFileSync(fd, 'utf8');
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`Corrupted JSON in folder store file: ${this.storePath}`);
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { grants?: unknown }).grants)) {
      return [];
    }

    const valid: SharedFolderGrant[] = [];
    for (const item of (parsed as { grants: unknown[] }).grants) {
      if (!item || typeof item !== 'object') continue;
      const g = item as Record<string, unknown>;
      if (
        typeof g.id !== 'string' ||
        typeof g.hostPath !== 'string' ||
        typeof g.mountName !== 'string' ||
        (g.mode !== 'ro' && g.mode !== 'rw') ||
        typeof g.enabled !== 'boolean'
      ) {
        continue;
      }
      valid.push({
        id: g.id,
        hostPath: g.hostPath,
        mountName: g.mountName,
        mode: g.mode,
        enabled: g.enabled,
        addedAt: typeof g.addedAt === 'number' ? g.addedAt : Date.now(),
        lastSnapshotId: typeof g.lastSnapshotId === 'string' ? g.lastSnapshotId : null,
        lastSnapshotAt: typeof g.lastSnapshotAt === 'number' ? g.lastSnapshotAt : null,
      });
    }
    return valid;
  }

  private saveToDisk(): void {
    const parentDir = path.dirname(this.storePath);
    ensurePrivateUserDir(parentDir);

    try {
      const existing = fs.lstatSync(this.storePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`Refusing to overwrite symlink or non-regular file: ${this.storePath}`);
      }
      const uid = currentUid();
      if (uid !== null && existing.uid !== uid) {
        throw new Error(`Refusing to overwrite folder store owned by another user: ${this.storePath}`);
      }
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT')) throw err;
    }

    const tmpPath = path.join(
      parentDir,
      `.vm-folders.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
    );
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);

    let fd: number | null = null;
    try {
      fd = fs.openSync(tmpPath, flags, 0o600);
      const payload = JSON.stringify({ version: 1, grants: this.grants }, null, 2) + '\n';
      fs.writeFileSync(fd, payload, 'utf8');
      if (currentUid() !== null) {
        fs.fchmodSync(fd, 0o600);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmpPath, this.storePath);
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
}
