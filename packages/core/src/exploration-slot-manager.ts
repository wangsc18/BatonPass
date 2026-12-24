/**
 * Stage 7 · Multi-Harness Parallel Exploration Slot Manager (`ExplorationSlotManager`).
 *
 * Implements Codex §1 P0 guardrails (`HARNESS_OF_HARNESSES_LANDING_REVIEW.md` §1):
 * - Persists slot state & immutable per-slot baselines/checkpoints in private app storage
 *   `~/.batonpass/exploration-slots/` (`0o700` dirs / `0o600` atomic `O_CREAT|O_EXCL|O_NOFOLLOW`
 *   writes; strictly rejects `Library/Caches`).
 * - Policy & budget gatekeeping (`enabled`, `maxConcurrentSlots`, `maxBranchesPerTask`,
 *   `defaultSlotTtlMs`, `allowMultiHarnessParallel`): when `enabled === false`, Agent-initiated
 *   forks are rejected while explicit trusted host UI calls (`initiatedBy: 'host_user'`) succeed.
 * - Four-point authorization re-verification during `createExplorationSlot`:
 *   1. Before prepare: verify source `FolderGrant` exists, is enabled, writable (unless explicit
 *      host-user read-only copy), and capture `grantGeneration`.
 *   2. Async/sync APFS CoW clone into unmounted `.staging-<slotId>` directory.
 *   3. Immediately after clone (and before mount): re-verify `grantGeneration` unchanged, grant
 *      still enabled & un-downgraded, policy/context still valid; on ANY change, immediately clean
 *      up temp dir and throw `GRANT_REVOKED_DURING_CLONE` — late results NEVER mount!
 *   4. Register into `DesiredMountTable`, persist atomically (`0o600`), then verify & look up
 *      effective `guestPath` from `DesiredMountTable` before returning `ExplorationSlotPublicView`
 *      (strictly ZERO `hostPath`).
 * - True multi-Harness parallelism (`dsh`, `claude-code`, `codex`, ...) with strict per-slot
 *   baseline isolation by `(sourceGrantId, branchId, slotId)`: modifying identically named files
 *   across concurrent slots never overwrites or cross-contaminates baselines.
 * - Always attaches honest boundary disclaimer `EXPLORATION_ISOLATION_NOTICE`.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentSessionIdentity,
  DesiredMountTableSnapshot,
  ExplorationPolicyConfig,
  ExplorationSlotPublicView,
  ExplorationSlotRecord,
  ExplorationSlotStatus,
  FolderDiffSummary,
  SharedFolderGrant,
} from '@batonpass/protocol';
import type { ApfsFolderTimeMachine } from './apfs-clone.js';
import {
  hashRegularFileFastSync,
  isProtectedGitSegment,
  writeAllFdSync,
} from './fast-fs-client.js';
import { ensurePrivateUserDir } from './live-state.js';
import { DesiredMountTable } from './mount-table.js';
import {
  sanitizeAgentSessionIdentity,
  sanitizeTrajectoryText,
} from './trajectory-store.js';

/**
 * Persistent `0o700` host directory for mountable APFS CoW exploration slots.
 * Placed under `~/Library/Application Support/BatonPassSlots/exploration-slots` (NOT `Library/Caches`
 * and strictly outside `~/.batonpass` and `~/Library/Application Support/BatonPass` so Swift
 * `HostFolderPolicy` allows mounting leaf slot `work/` dirs while keeping tokens, logs, and VM disks isolated).
 */
export const DEFAULT_EXPLORATION_SLOTS_DIR = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'BatonPassSlots',
  'exploration-slots',
);

export const EXPLORATION_ISOLATION_NOTICE =
  '隔离分支槽防止多 Harness 并发覆盖与基线串线；同虚拟机内进程不构成防恶意偷看的强盲测隔离。';

export const DEFAULT_EXPLORATION_POLICY: Readonly<ExplorationPolicyConfig> = Object.freeze({
  enabled: false,
  maxConcurrentSlots: 4,
  maxBranchesPerTask: 8,
  defaultSlotTtlMs: 2 * 60 * 60 * 1000, // 2 hours
  allowMultiHarnessParallel: true,
});

const MAX_REGISTRY_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_CONCURRENT_SLOTS_CAP = 16;
const MAX_BRANCHES_PER_TASK_CAP = 64;
const MIN_SLOT_TTL_MS = 1_000;
const MAX_SLOT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

export type ExplorationSlotErrorCode =
  | 'UNSAFE_STORAGE_PATH'
  | 'INVALID_STORE'
  | 'INVALID_POLICY'
  | 'EXPLORATION_DISABLED'
  | 'CONCURRENT_SLOT_LIMIT_EXCEEDED'
  | 'TASK_BRANCH_LIMIT_EXCEEDED'
  | 'MULTI_HARNESS_PARALLEL_DISABLED'
  | 'GRANT_NOT_FOUND'
  | 'GRANT_DISABLED'
  | 'GRANT_READ_ONLY'
  | 'GRANT_REVOKED_DURING_CLONE'
  | 'CLONE_FAILED'
  | 'SYMLINK_ESCAPE'
  | 'SLOT_NOT_FOUND'
  | 'SLOT_NOT_ACTIVE'
  | 'INVALID_ARGUMENT';

export class ExplorationSlotError extends Error {
  readonly code: ExplorationSlotErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ExplorationSlotErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ExplorationSlotError';
    this.code = code;
    this.details = details;
  }
}

export type SlotCloneFn = (
  srcDir: string,
  dstDir: string,
) => Promise<'apfs_clonefile' | 'copy_fallback' | void> | 'apfs_clonefile' | 'copy_fallback' | void;

export type SlotVerifyStage = 'before_prepare' | 'after_clone' | 'before_mount' | 'before_deliver';

export interface ExplorationSlotManagerOptions {
  /** Private persistent directory (`~/.batonpass/exploration-slots/`, strictly never `Library/Caches`). */
  slotsDir?: string;
  /** Shared authoritative desired mount table. A fresh one is created if omitted. */
  mountTable?: DesiredMountTable;
  /** Optional `ApfsFolderTimeMachine` used when materializing sealed snapshots via APFS CoW. */
  timeMachine?: ApfsFolderTimeMachine;
  /** Optional custom directory clone function (useful for APFS CoW injection or testing). */
  cloneDir?: SlotCloneFn;
  /** Optional grant resolver for authorization verification at all 4 Codex §1 P0 checkpoints. */
  resolveGrant?: (grantId: string) => SharedFolderGrant | null | undefined;
  /** Optional override for reading current `grantGeneration` (defaults to `mountTable.getGrantGeneration()`). */
  getGrantGeneration?: () => number;
  /** Initial policy overrides applied when creating a fresh registry (does not clobber persisted policy unless `overridePersistedPolicy` is set). */
  initialPolicy?: Partial<ExplorationPolicyConfig>;
  /** Optional path to native `batonpass-clone` binary. */
  cloneBinaryPath?: string;
  /** Whether to rehydrate active slots into `mountTable` on startup (default `true`). */
  rehydrateActiveMounts?: boolean;
  /** Injectable wall-clock for deterministic tests. */
  now?: () => number;
}

export interface CreateExplorationSlotParams {
  /** Source `FolderGrant` ID authorizing access to the underlying dataset. */
  sourceGrantId: string;
  /** Base process-tree node ID from which this exploration slot forks. */
  baseNodeId: string;
  /** Optional immutable snapshot ID on `timeMachine` to materialize instead of cloning live `grant.hostPath`. */
  baseSnapshotId?: string;
  /** Optional caller-supplied branchId; auto-allocated if omitted. */
  branchId?: string;
  /** Human-readable branch label. */
  branchLabel: string;
  /** Declared hypothesis / premise for this exploration branch. */
  premise: string;
  /** Optional task ID for `maxBranchesPerTask` budget enforcement. */
  taskId?: string;
  /** Assigned agent/harness identity (e.g., `dsh`, `claude-code`, `codex`). */
  assignedHarness?: AgentSessionIdentity;
  /** Caller origin: `'host_user'` bypasses `policy.enabled === false`; `'agent'` (default) requires `policy.enabled === true`. */
  initiatedBy?: 'agent' | 'host_user';
  /** Host-only opt-in to create a writable isolated copy from a read-only grant (explicit purpose). */
  allowFromReadOnlyGrant?: boolean;
  /** Optional per-slot TTL override (bounded by `[1s, 7d]`). */
  ttlMs?: number;
  /** Optional per-call grant resolver override. */
  resolveGrant?: (grantId: string) => SharedFolderGrant | null | undefined;
  /** Optional per-call grantGeneration provider override. */
  getGrantGeneration?: () => number;
  /** Optional per-call clone override. */
  cloneDir?: SlotCloneFn;
  /** Optional hook verifying seat / branch head / recipient liveness at all 4 Codex §1 checkpoints. */
  verifyLiveContext?: (stage: SlotVerifyStage) => Promise<boolean> | boolean;
  /** Optional deterministic test hook invoked immediately after clone and BEFORE post-clone re-verification. */
  afterCloneBeforeVerifyHook?: () => Promise<void> | void;
}

export interface SlotChangesSummary {
  slotId: string;
  branchId: string;
  sourceGrantId: string;
  mountName: string;
  guestPath: string;
  baselineSnapshotId: string;
  comparedAgainst: 'baseline' | 'last_seal';
  added: string[];
  modified: string[];
  deleted: string[];
  changedFileCount: number;
  skippedGit: boolean;
  inspectedAt: number;
}

export interface SealSlotCheckpointResult {
  checkpointId: string;
  snapshotId: string;
  slotId: string;
  branchId: string;
  sourceGrantId: string;
  mountName: string;
  guestPath: string;
  label: string;
  sealedAt: number;
  fileCount: number;
  totalBytes: number;
  method: 'apfs_clonefile' | 'copy_fallback';
  diff: FolderDiffSummary;
  slot: ExplorationSlotPublicView;
}

export interface RevokeGrantSlotsResult {
  grantId: string;
  grantGeneration: number;
  mountGeneration: number;
  revokedSlotIds: string[];
  revokedMountNames: string[];
  mountTableSnapshot: DesiredMountTableSnapshot;
}

export interface ReleaseSlotResult {
  slot: ExplorationSlotPublicView;
  mountGeneration: number;
  mountTableSnapshot: DesiredMountTableSnapshot;
}

interface SlotManifestFileEntry {
  kind: 'file';
  size: number;
  mode: number;
  sha256: string;
}

interface SlotManifestSymlinkEntry {
  kind: 'symlink';
  linkTarget: string;
}

type SlotManifestEntry = SlotManifestFileEntry | SlotManifestSymlinkEntry;

interface PersistedSlotManifest {
  version: 1;
  slotId: string;
  branchId: string;
  sourceGrantId: string;
  capturedAt: number;
  entries: Record<string, SlotManifestEntry>;
}

export interface ExplorationSnapshotAlias {
  slotId: string;
  checkpointId: string;
  tmSnapshotId: string;
}

interface PersistedExplorationSlotsFile {
  version: 1;
  nextBranchSeq: number;
  policy: ExplorationPolicyConfig;
  retiredMountNames: string[];
  retiredSlotIds: string[];
  taskBranchCounts: Record<string, number>;
  revokedGrantGenerations: Record<string, number>;
  snapshotAliases?: ExplorationSnapshotAlias[];
  slots: ExplorationSlotRecord[];
}

function defaultCloneBinaryPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'macos-vm', 'bin', 'batonpass-clone');
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === code);
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(dirFd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM' && code !== 'ENOTSUP') {
      throw err;
    }
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd);
      } catch {}
    }
  }
}

function assertNonCachePersistentDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  const homeCaches = path
    .resolve(os.homedir(), 'Library', 'Caches')
    .replace(/\\/g, '/')
    .toLowerCase();
  const normalized = resolved.replace(/\\/g, '/').toLowerCase();
  if (
    normalized === homeCaches ||
    normalized.startsWith(`${homeCaches}/`) ||
    /(^|\/)library\/caches(\/|$)/i.test(normalized)
  ) {
    throw new ExplorationSlotError(
      'UNSAFE_STORAGE_PATH',
      `Refusing exploration-slot persistent storage inside Library/Caches: "${resolved}"`,
    );
  }
  return resolved;
}

function writeAtomicJson0600(filePath: string, data: unknown, maxBytes: number): void {
  const resolved = path.resolve(filePath);
  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
  if (payload.length > maxBytes) {
    throw new ExplorationSlotError(
      'INVALID_STORE',
      `Refusing oversized exploration-slot JSON (${payload.length} > ${maxBytes} bytes)`,
    );
  }
  const parentDir = ensurePrivateUserDir(path.dirname(resolved));

  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new ExplorationSlotError(
        'INVALID_STORE',
        `Refusing unsafe exploration-slot target (symlink or non-file): ${resolved}`,
      );
    }
    const uid = currentUid();
    if (uid !== null && existing.uid !== uid) {
      throw new ExplorationSlotError(
        'INVALID_STORE',
        `Refusing to overwrite file owned by another user: ${resolved}`,
      );
    }
  } catch (err) {
    if (!isErrnoCode(err, 'ENOENT')) throw err;
  }

  const tmpPath = path.join(
    parentDir,
    `.slot-store.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    writeAllFdSync(fd, payload, payload.length);
    if (currentUid() !== null) {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, resolved);
    fsyncDirectoryBestEffort(parentDir);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function readStrictJson0600<T>(filePath: string, maxBytes: number): T | null {
  const resolved = path.resolve(filePath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return null;
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ExplorationSlotError(
      'INVALID_STORE',
      `Refusing symlink or non-regular file: ${resolved}`,
    );
  }
  const uid = currentUid();
  if (uid !== null && lst.uid !== uid) {
    throw new ExplorationSlotError(
      'INVALID_STORE',
      `Exploration-slot file not owned by current user: ${resolved}`,
    );
  }
  if (uid !== null && (lst.mode & 0o077) !== 0) {
    throw new ExplorationSlotError(
      'INVALID_STORE',
      `Exploration-slot file has overly broad permissions (0${(lst.mode & 0o777).toString(8)}); expected 0600`,
    );
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      throw new ExplorationSlotError(
        'INVALID_STORE',
        `Exploration-slot file invalid or exceeds ${maxBytes} bytes: ${resolved}`,
      );
    }
    const raw = fs.readFileSync(fd, 'utf8');
    try {
      return JSON.parse(raw) as T;
    } catch (parseErr) {
      throw new ExplorationSlotError(
        'INVALID_STORE',
        `Corrupted JSON in exploration-slot file: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      );
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function copyFileNoFollowExclusive(srcFile: string, dstFile: string, mode: number): void {
  const srcFd = fs.openSync(srcFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const dstFd = fs.openSync(
      dstFile,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      mode & 0o777,
    );
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      let n = 0;
      while ((n = fs.readSync(srcFd, buf, 0, buf.length, null)) > 0) {
        writeAllFdSync(dstFd, buf, n);
      }
      if (currentUid() !== null) {
        fs.fchmodSync(dstFd, mode & 0o777);
      }
    } finally {
      fs.closeSync(dstFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
}

function assertSymlinkTargetInsideRoot(rootDir: string, symlinkAbs: string, linkTarget: string): void {
  if (path.isAbsolute(linkTarget)) {
    throw new ExplorationSlotError(
      'SYMLINK_ESCAPE',
      `Refusing absolute symlink target "${linkTarget}" inside exploration slot`,
    );
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(path.dirname(symlinkAbs), linkTarget);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new ExplorationSlotError(
      'SYMLINK_ESCAPE',
      `Refusing symlink escaping slot root: "${linkTarget}"`,
    );
  }
}

/**
 * Safe recursive copy that never follows symlinks, enforces symlink confinement inside `dstRoot`,
 * skips `.git`/`.GIT`, and ignores special files (FIFOs/sockets/devices).
 */
function copyDirectoryTreeSafe(
  srcDir: string,
  dstDir: string,
  dstRoot: string = dstDir,
  depth = 0,
): { fileCount: number; totalBytes: number } {
  if (depth > 64) {
    throw new ExplorationSlotError('CLONE_FAILED', 'Directory nesting depth exceeded 64');
  }
  const srcStat = fs.lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new ExplorationSlotError(
      'SYMLINK_ESCAPE',
      `Clone source must be a non-symlink directory: ${srcDir}`,
    );
  }
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });

  let fileCount = 0;
  let totalBytes = 0;
  const entries = fs.readdirSync(srcDir);
  for (const name of entries) {
    if (isProtectedGitSegment(name)) continue;
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(srcPath);
      assertSymlinkTargetInsideRoot(dstRoot, dstPath, target);
      fs.symlinkSync(target, dstPath);
      fileCount += 1;
    } else if (st.isDirectory()) {
      const sub = copyDirectoryTreeSafe(srcPath, dstPath, dstRoot, depth + 1);
      fileCount += sub.fileCount;
      totalBytes += sub.totalBytes;
    } else if (st.isFile()) {
      const safeMode = (st.mode & 0o100) !== 0 ? 0o700 : 0o600;
      copyFileNoFollowExclusive(srcPath, dstPath, safeMode);
      fileCount += 1;
      totalBytes += st.size;
    }
  }
  return { fileCount, totalBytes };
}

function execCloneBinary(binPath: string, srcDir: string, dstDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(binPath, [srcDir, dstDir], { timeout: 30_000 }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error(`batonpass-clone failed: ${stderr.trim() || err.message}`));
        return;
      }
      resolve();
    });
  });
}

function scanDirectoryToManifest(
  rootDir: string,
): { entries: Record<string, SlotManifestEntry>; fileCount: number; totalBytes: number } {
  const rootSt = fs.lstatSync(rootDir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new ExplorationSlotError(
      'SYMLINK_ESCAPE',
      `Slot directory must be a non-symlink directory: ${rootDir}`,
    );
  }
  const entries: Record<string, SlotManifestEntry> = {};
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > 64) return;
    const names = fs.readdirSync(absDir).sort();
    for (const name of names) {
      if (isProtectedGitSegment(name)) continue;
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      const st = fs.lstatSync(absChild);
      if (st.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(absChild);
        assertSymlinkTargetInsideRoot(rootDir, absChild, linkTarget);
        entries[relChild] = { kind: 'symlink', linkTarget };
        fileCount += 1;
      } else if (st.isDirectory()) {
        walk(absChild, relChild, depth + 1);
      } else if (st.isFile()) {
        const hashed = hashRegularFileFastSync(absChild);
        entries[relChild] = {
          kind: 'file',
          size: hashed.size,
          mode: st.mode & 0o777,
          sha256: hashed.sha256,
        };
        fileCount += 1;
        totalBytes += hashed.size;
      }
    }
  };

  walk(rootDir, '', 0);
  return { entries, fileCount, totalBytes };
}

function diffManifests(
  baseline: Record<string, SlotManifestEntry>,
  current: Record<string, SlotManifestEntry>,
): FolderDiffSummary {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  for (const [relPath, curEntry] of Object.entries(current)) {
    const baseEntry = baseline[relPath];
    if (!baseEntry) {
      added.push(relPath);
    } else if (baseEntry.kind !== curEntry.kind) {
      modified.push(relPath);
    } else if (baseEntry.kind === 'symlink' && curEntry.kind === 'symlink') {
      if (baseEntry.linkTarget !== curEntry.linkTarget) {
        modified.push(relPath);
      }
    } else if (baseEntry.kind === 'file' && curEntry.kind === 'file') {
      if (baseEntry.size !== curEntry.size || baseEntry.sha256 !== curEntry.sha256) {
        modified.push(relPath);
      }
    }
  }

  for (const relPath of Object.keys(baseline)) {
    if (!Object.prototype.hasOwnProperty.call(current, relPath)) {
      deleted.push(relPath);
    }
  }

  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted, skippedGit: true };
}

function validateAndMergePolicy(
  base: ExplorationPolicyConfig,
  partial?: Partial<ExplorationPolicyConfig>,
): ExplorationPolicyConfig {
  const next: ExplorationPolicyConfig = { ...base };
  if (!partial) return next;

  if (partial.enabled !== undefined) {
    if (typeof partial.enabled !== 'boolean') {
      throw new ExplorationSlotError('INVALID_POLICY', 'policy.enabled must be a boolean');
    }
    next.enabled = partial.enabled;
  }
  if (partial.maxConcurrentSlots !== undefined) {
    if (
      typeof partial.maxConcurrentSlots !== 'number' ||
      !Number.isSafeInteger(partial.maxConcurrentSlots) ||
      partial.maxConcurrentSlots < 1 ||
      partial.maxConcurrentSlots > MAX_CONCURRENT_SLOTS_CAP
    ) {
      throw new ExplorationSlotError(
        'INVALID_POLICY',
        `policy.maxConcurrentSlots must be an integer between 1 and ${MAX_CONCURRENT_SLOTS_CAP}`,
      );
    }
    next.maxConcurrentSlots = partial.maxConcurrentSlots;
  }
  if (partial.maxBranchesPerTask !== undefined) {
    if (
      typeof partial.maxBranchesPerTask !== 'number' ||
      !Number.isSafeInteger(partial.maxBranchesPerTask) ||
      partial.maxBranchesPerTask < 1 ||
      partial.maxBranchesPerTask > MAX_BRANCHES_PER_TASK_CAP
    ) {
      throw new ExplorationSlotError(
        'INVALID_POLICY',
        `policy.maxBranchesPerTask must be an integer between 1 and ${MAX_BRANCHES_PER_TASK_CAP}`,
      );
    }
    next.maxBranchesPerTask = partial.maxBranchesPerTask;
  }
  if (partial.defaultSlotTtlMs !== undefined) {
    if (
      typeof partial.defaultSlotTtlMs !== 'number' ||
      !Number.isFinite(partial.defaultSlotTtlMs) ||
      partial.defaultSlotTtlMs < MIN_SLOT_TTL_MS ||
      partial.defaultSlotTtlMs > MAX_SLOT_TTL_MS
    ) {
      throw new ExplorationSlotError(
        'INVALID_POLICY',
        `policy.defaultSlotTtlMs must be between ${MIN_SLOT_TTL_MS}ms and ${MAX_SLOT_TTL_MS}ms`,
      );
    }
    next.defaultSlotTtlMs = Math.floor(partial.defaultSlotTtlMs);
  }
  if (partial.allowMultiHarnessParallel !== undefined) {
    if (typeof partial.allowMultiHarnessParallel !== 'boolean') {
      throw new ExplorationSlotError(
        'INVALID_POLICY',
        'policy.allowMultiHarnessParallel must be a boolean',
      );
    }
    next.allowMultiHarnessParallel = partial.allowMultiHarnessParallel;
  }
  return next;
}

/**
 * Strictly constructs a sanitized `ExplorationSlotPublicView` by whitelisting ONLY public fields.
 * Guarantees ZERO `hostPath`, `hostSlotDir`, or host-private paths ever leak to Guest/MCP/UI.
 */
function toPublicSlotView(record: ExplorationSlotRecord): ExplorationSlotPublicView {
  const safeHarness = sanitizeAgentSessionIdentity(record.assignedHarness);
  return {
    slotId: record.slotId,
    slotLeaseId: record.slotLeaseId,
    mountName: record.mountName,
    guestPath: record.guestPath,
    branchId: record.branchId,
    branchLabel: record.branchLabel,
    sourceGrantId: record.sourceGrantId,
    sourceMountName: record.sourceMountName,
    baseNodeId: record.baseNodeId,
    premise: record.premise,
    ...(safeHarness ? { assignedHarness: safeHarness } : {}),
    grantGeneration: record.grantGeneration,
    mountGeneration: record.mountGeneration,
    status: record.status,
    ...(record.lastSealedNodeId !== undefined ? { lastSealedNodeId: record.lastSealedNodeId } : {}),
    changedFileCount: record.changedFileCount,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
    ...(record.releaseReason !== undefined ? { releaseReason: record.releaseReason } : {}),
    isolationNotice: EXPLORATION_ISOLATION_NOTICE,
  };
}

function cloneSlotRecord(record: ExplorationSlotRecord): ExplorationSlotRecord {
  const safeHarness = sanitizeAgentSessionIdentity(record.assignedHarness);
  return {
    version: 1,
    slotId: record.slotId,
    slotLeaseId: record.slotLeaseId,
    mountName: record.mountName,
    guestPath: record.guestPath,
    branchId: record.branchId,
    branchLabel: record.branchLabel,
    sourceGrantId: record.sourceGrantId,
    sourceMountName: record.sourceMountName,
    baseNodeId: record.baseNodeId,
    premise: record.premise,
    ...(safeHarness ? { assignedHarness: safeHarness } : {}),
    grantGeneration: record.grantGeneration,
    mountGeneration: record.mountGeneration,
    status: record.status,
    ...(record.lastSealedNodeId !== undefined ? { lastSealedNodeId: record.lastSealedNodeId } : {}),
    changedFileCount: record.changedFileCount,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
    ...(record.releaseReason !== undefined ? { releaseReason: record.releaseReason } : {}),
    isolationNotice: EXPLORATION_ISOLATION_NOTICE,
    hostSlotDir: record.hostSlotDir,
    baselineSnapshotId: record.baselineSnapshotId,
    ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
  };
}

export class ExplorationSlotManager {
  private readonly slotsDir: string;
  private readonly registryPath: string;
  private readonly mountTable: DesiredMountTable;
  private readonly timeMachine?: ApfsFolderTimeMachine;
  private readonly cloneDir?: SlotCloneFn;
  private readonly defaultResolveGrant?: (grantId: string) => SharedFolderGrant | null | undefined;
  private readonly defaultGetGrantGeneration?: () => number;
  private readonly cloneBinaryPath: string;
  private readonly now: () => number;

  private policy: ExplorationPolicyConfig;
  private nextBranchSeq = 1;
  private readonly slots = new Map<string, ExplorationSlotRecord>();
  private readonly retiredMountNames = new Set<string>();
  private readonly retiredSlotIds = new Set<string>();
  private readonly taskBranchCounts = new Map<string, number>();
  private readonly revokedGrantGenerations = new Map<string, number>();
  private readonly snapshotAliases: ExplorationSnapshotAlias[] = [];
  private inFlightTotal = 0;
  private readonly inFlightByTask = new Map<string, number>();
  private readonly inFlightHarnesses = new Map<string, AgentSessionIdentity>();
  private inFlightSeq = 0;

  constructor(opts: ExplorationSlotManagerOptions = {}) {
    this.slotsDir = assertNonCachePersistentDir(opts.slotsDir ?? DEFAULT_EXPLORATION_SLOTS_DIR);
    this.registryPath = path.join(this.slotsDir, 'registry.json');
    this.mountTable = opts.mountTable ?? new DesiredMountTable();
    this.timeMachine = opts.timeMachine;
    this.cloneDir = opts.cloneDir;
    this.defaultResolveGrant = opts.resolveGrant;
    this.defaultGetGrantGeneration = opts.getGrantGeneration;
    this.cloneBinaryPath = path.resolve(opts.cloneBinaryPath ?? defaultCloneBinaryPath());
    this.now = opts.now ?? (() => Date.now());

    // Protect slotsDir so user_share can NEVER expose exploration slot storage or its ancestors
    this.mountTable.addProtectedRoot(this.slotsDir);

    this.policy = validateAndMergePolicy(DEFAULT_EXPLORATION_POLICY, opts.initialPolicy);
    this.loadAndRecoverFromDisk(opts.rehydrateActiveMounts !== false);
  }

  getSlotsDir(): string {
    return this.slotsDir;
  }

  getMountTable(): DesiredMountTable {
    return this.mountTable;
  }

  getPolicy(): ExplorationPolicyConfig {
    return { ...this.policy };
  }

  setPolicy(partial: Partial<ExplorationPolicyConfig>): ExplorationPolicyConfig {
    const prev = { ...this.policy };
    const next = validateAndMergePolicy(this.policy, partial);
    this.policy = next;
    try {
      this.persist();
    } catch (err) {
      this.policy = prev;
      throw err;
    }
    return { ...this.policy };
  }

  /**
   * Creates an APFS CoW isolated exploration slot with Codex §1 P0 four-point authorization
   * re-verification:
   *   1. Pre-prepare grant & policy/budget check
   *   2. CoW clone into unmounted `.staging-<slotId>`
   *   3. Post-clone re-verification of `grantGeneration`, grant enabled/mode, & liveness
   *      (fail-closed cleanup + `GRANT_REVOKED_DURING_CLONE` on any revocation/downgrade!)
   *   4. Mount registration in `DesiredMountTable`, atomic `0o600` persistence, and pre-delivery
   *      re-verification & guestPath reverse lookup from `DesiredMountTable`.
   */
  async createExplorationSlot(
    params: CreateExplorationSlotParams,
  ): Promise<ExplorationSlotPublicView> {
    if (!params || typeof params !== 'object') {
      throw new ExplorationSlotError('INVALID_ARGUMENT', 'createExplorationSlot params are required');
    }
    if (!SAFE_ID_RE.test(params.sourceGrantId)) {
      throw new ExplorationSlotError(
        'INVALID_ARGUMENT',
        `Invalid sourceGrantId: "${String(params.sourceGrantId)}"`,
      );
    }
    if (!SAFE_ID_RE.test(params.baseNodeId)) {
      throw new ExplorationSlotError(
        'INVALID_ARGUMENT',
        `Invalid baseNodeId: "${String(params.baseNodeId)}"`,
      );
    }
    if (params.branchId !== undefined && !SAFE_ID_RE.test(params.branchId)) {
      throw new ExplorationSlotError(
        'INVALID_ARGUMENT',
        `Invalid branchId: "${String(params.branchId)}"`,
      );
    }

    const initiatedBy = params.initiatedBy ?? 'agent';
    const resolveGrant = params.resolveGrant ?? this.defaultResolveGrant;
    const getGrantGen =
      params.getGrantGeneration ??
      this.defaultGetGrantGeneration ??
      (() => this.mountTable.getGrantGeneration());

    // Sweep expired slots before checking concurrency caps
    this.expireStaleSlots();

    // 0. Policy & budget gatekeeping
    if (initiatedBy !== 'host_user' && !this.policy.enabled) {
      throw new ExplorationSlotError(
        'EXPLORATION_DISABLED',
        'Autonomous exploration forks are disabled by host policy (setPolicy({ enabled: true }) or initiate explicitly from host UI)',
      );
    }

    const activeSlots = this.getActiveRecords();
    if (activeSlots.length + this.inFlightTotal >= this.policy.maxConcurrentSlots) {
      throw new ExplorationSlotError(
        'CONCURRENT_SLOT_LIMIT_EXCEEDED',
        `Active exploration slots (${activeSlots.length + this.inFlightTotal}) reached maxConcurrentSlots (${this.policy.maxConcurrentSlots})`,
        {
          activeCount: activeSlots.length,
          inFlightCount: this.inFlightTotal,
          maxConcurrentSlots: this.policy.maxConcurrentSlots,
        },
      );
    }

    const taskId = params.taskId?.trim() || undefined;
    if (taskId) {
      const usedBranches =
        (this.taskBranchCounts.get(taskId) ?? 0) + (this.inFlightByTask.get(taskId) ?? 0);
      if (usedBranches >= this.policy.maxBranchesPerTask) {
        throw new ExplorationSlotError(
          'TASK_BRANCH_LIMIT_EXCEEDED',
          `Task "${taskId}" reached maxBranchesPerTask (${this.policy.maxBranchesPerTask})`,
          { taskId, usedBranches, maxBranchesPerTask: this.policy.maxBranchesPerTask },
        );
      }
    }

    const sanitizedHarness = sanitizeAgentSessionIdentity(params.assignedHarness);
    if (!this.policy.allowMultiHarnessParallel && sanitizedHarness) {
      const otherHarness = activeSlots.find(
        (s) =>
          s.assignedHarness &&
          (s.assignedHarness.harness !== sanitizedHarness.harness ||
            s.assignedHarness.agentId !== sanitizedHarness.agentId),
      );
      if (otherHarness) {
        throw new ExplorationSlotError(
          'MULTI_HARNESS_PARALLEL_DISABLED',
          `Multi-harness parallel exploration is disabled while "${otherHarness.assignedHarness?.harness}" holds active slot "${otherHarness.slotId}"`,
        );
      }
      for (const inFlightHarness of this.inFlightHarnesses.values()) {
        if (
          inFlightHarness.harness !== sanitizedHarness.harness ||
          inFlightHarness.agentId !== sanitizedHarness.agentId
        ) {
          throw new ExplorationSlotError(
            'MULTI_HARNESS_PARALLEL_DISABLED',
            `Multi-harness parallel exploration is disabled while "${inFlightHarness.harness}" is preparing an exploration slot`,
          );
        }
      }
    }

    // Stage 7.3 P0-4: Reserve concurrency, task-branch, and harness budget synchronously
    // IMMEDIATELY after limit checks and strictly BEFORE any `await` (including `verifyLiveContext`),
    // guaranteeing concurrent async callers can NEVER overshoot `maxConcurrentSlots` or `maxBranchesPerTask`.
    const reservationKey = `inflight_${++this.inFlightSeq}`;
    this.inFlightTotal += 1;
    if (taskId) {
      this.inFlightByTask.set(taskId, (this.inFlightByTask.get(taskId) ?? 0) + 1);
    }
    if (sanitizedHarness) {
      this.inFlightHarnesses.set(reservationKey, sanitizedHarness);
    }

    let slotId: string | null = null;
    let mountName: string | null = null;
    let stagingEnvelope: string | null = null;
    let finalEnvelope: string | null = null;
    let mountedInTable = false;
    let movedToFinal = false;

    try {
      // 1. Checkpoint 1 — Pre-prepare authorization verification
      if (!resolveGrant) {
        throw new ExplorationSlotError(
          'GRANT_NOT_FOUND',
          'Cannot verify source FolderGrant: no resolveGrant provider configured',
        );
      }
      const initialGrant = resolveGrant(params.sourceGrantId);
      if (!initialGrant) {
        throw new ExplorationSlotError(
          'GRANT_NOT_FOUND',
          `Source FolderGrant not found: "${params.sourceGrantId}"`,
        );
      }
      if (!initialGrant.enabled) {
        throw new ExplorationSlotError(
          'GRANT_DISABLED',
          `Source FolderGrant "${params.sourceGrantId}" is disabled`,
        );
      }
      const allowRoCopy = initiatedBy === 'host_user' && params.allowFromReadOnlyGrant === true;
      if (initialGrant.mode !== 'rw' && !allowRoCopy) {
        throw new ExplorationSlotError(
          'GRANT_READ_ONLY',
          `Source FolderGrant "${params.sourceGrantId}" is read-only; writable exploration slot denied`,
        );
      }

      const capturedGrantGen = getGrantGen();
      const capturedGrantMode = initialGrant.mode;
      const capturedSourceDir = this.verifyNonSymlinkDir(initialGrant.hostPath);

      if (params.verifyLiveContext) {
        const ok = await params.verifyLiveContext('before_prepare');
        if (!ok) {
          throw new ExplorationSlotError(
            'GRANT_REVOKED_DURING_CLONE',
            'Live context check failed before preparing exploration slot',
          );
        }
      }

      slotId = this.allocateUniqueSlotId();
      const slotLeaseId = `slease_${crypto.randomBytes(8).toString('hex')}`;
      const branchId = params.branchId ?? this.allocateBranchId();
      mountName = this.mountTable.allocateSlotMountName('explore_slot');
      const cleanBranchLabel =
        sanitizeTrajectoryText(params.branchLabel, 120) || `探索分支 ${branchId}`;
      const cleanPremise = sanitizeTrajectoryText(params.premise, 400) || '未声明前提';
      const cleanSourceMountName =
        sanitizeTrajectoryText(initialGrant.mountName, 80) || params.sourceGrantId;

      ensurePrivateUserDir(this.slotsDir);
      stagingEnvelope = path.join(this.slotsDir, `.staging-${slotId}`);
      const stagingWorkDir = path.join(stagingEnvelope, 'work');
      finalEnvelope = path.join(this.slotsDir, slotId);
      const finalWorkDir = path.join(finalEnvelope, 'work');

      const assertStillAuthorized = async (stage: SlotVerifyStage): Promise<void> => {
        const latestGen = getGrantGen();
        const revokedGen = this.revokedGrantGenerations.get(params.sourceGrantId);
        if (latestGen !== capturedGrantGen) {
          throw new ExplorationSlotError(
            'GRANT_REVOKED_DURING_CLONE',
            `grantGeneration changed during exploration slot creation (${capturedGrantGen} -> ${latestGen}); aborting and cleaning up`,
            { stage, capturedGrantGen, latestGen, sourceGrantId: params.sourceGrantId },
          );
        }
        if (revokedGen !== undefined && revokedGen >= capturedGrantGen) {
          throw new ExplorationSlotError(
            'GRANT_REVOKED_DURING_CLONE',
            `Source grant "${params.sourceGrantId}" was revoked during clone (revokedGen=${revokedGen})`,
            { stage, capturedGrantGen, revokedGen, sourceGrantId: params.sourceGrantId },
          );
        }
        const freshGrant = resolveGrant(params.sourceGrantId);
        if (!freshGrant || !freshGrant.enabled) {
          throw new ExplorationSlotError(
            'GRANT_REVOKED_DURING_CLONE',
            `Source FolderGrant "${params.sourceGrantId}" was removed or disabled during clone`,
            { stage, sourceGrantId: params.sourceGrantId },
          );
        }
        if (freshGrant.mode !== capturedGrantMode) {
          throw new ExplorationSlotError(
            'GRANT_REVOKED_DURING_CLONE',
            `Source FolderGrant "${params.sourceGrantId}" mode changed (${capturedGrantMode} -> ${freshGrant.mode}) during clone`,
            { stage, capturedGrantMode, currentMode: freshGrant.mode },
          );
        }
        if (initiatedBy !== 'host_user' && !this.policy.enabled) {
          throw new ExplorationSlotError(
            'GRANT_REVOKED_DURING_CLONE',
            'Exploration policy was disabled during clone',
            { stage },
          );
        }
        if (params.verifyLiveContext) {
          const ok = await params.verifyLiveContext(stage);
          if (!ok) {
            throw new ExplorationSlotError(
              'GRANT_REVOKED_DURING_CLONE',
              `Live context verification failed at stage "${stage}"`,
              { stage },
            );
          }
        }
      };

      // 2. Async/Sync CoW clone into unmounted private staging directory
      ensurePrivateUserDir(stagingEnvelope);
      await this.cloneIntoWorkDir(
        params.sourceGrantId,
        capturedSourceDir,
        stagingWorkDir,
        params.baseSnapshotId,
        params.cloneDir ?? this.cloneDir,
      );

      // Capture per-slot isolated baseline manifest BEFORE mounting to VM
      const baselineScan = scanDirectoryToManifest(stagingWorkDir);
      const baselineSnapshotId =
        params.baseSnapshotId ?? `base_${slotId}_${crypto.randomBytes(4).toString('hex')}`;
      const baselineManifest: PersistedSlotManifest = {
        version: 1,
        slotId,
        branchId,
        sourceGrantId: params.sourceGrantId,
        capturedAt: this.now(),
        entries: baselineScan.entries,
      };
      writeAtomicJson0600(
        path.join(stagingEnvelope, 'baseline-manifest.json'),
        baselineManifest,
        MAX_MANIFEST_BYTES,
      );

      if (params.afterCloneBeforeVerifyHook) {
        await params.afterCloneBeforeVerifyHook();
      }

      // 3. Checkpoint 2 — Post-clone authorization re-verification (Codex §1 P0!)
      await assertStillAuthorized('after_clone');

      // Promote staging -> final private slot directory
      fs.renameSync(stagingEnvelope, finalEnvelope);
      movedToFinal = true;

      // Checkpoint 3 — Pre-mount authorization re-verification
      await assertStillAuthorized('before_mount');

      const mounted = this.mountTable.registerExploreSlot({
        mountName,
        hostPath: finalWorkDir,
        readOnly: false,
        slotId,
        grantId: params.sourceGrantId,
        branchId,
        grantGeneration: capturedGrantGen,
      });
      mountedInTable = true;

      const createdAt = this.now();
      const ttlMs = this.resolveSlotTtlMs(params.ttlMs);
      const record: ExplorationSlotRecord = {
        version: 1,
        slotId,
        slotLeaseId,
        mountName: mounted.entry.mountName,
        guestPath: mounted.publicView.guestPath,
        branchId,
        branchLabel: cleanBranchLabel,
        sourceGrantId: params.sourceGrantId,
        sourceMountName: cleanSourceMountName,
        baseNodeId: params.baseNodeId,
        premise: cleanPremise,
        ...(sanitizedHarness ? { assignedHarness: sanitizedHarness } : {}),
        grantGeneration: capturedGrantGen,
        mountGeneration: mounted.snapshot.mountGeneration,
        status: 'active',
        changedFileCount: 0,
        createdAt,
        updatedAt: createdAt,
        expiresAt: createdAt + ttlMs,
        isolationNotice: EXPLORATION_ISOLATION_NOTICE,
        hostSlotDir: mounted.entry.hostPath,
        baselineSnapshotId,
        ...(taskId ? { taskId } : {}),
      };

      // Persist atomically before exposing path
      this.slots.set(slotId, record);
      if (taskId) {
        this.taskBranchCounts.set(taskId, (this.taskBranchCounts.get(taskId) ?? 0) + 1);
      }
      try {
        this.persist();
      } catch (persistErr) {
        this.slots.delete(slotId);
        if (taskId) {
          this.taskBranchCounts.set(taskId, Math.max(0, (this.taskBranchCounts.get(taskId) ?? 1) - 1));
        }
        throw persistErr;
      }

      // 4. Checkpoint 4 — Pre-delivery verification & reverse lookup from live DesiredMountTable
      await assertStillAuthorized('before_deliver');
      const liveGuestPath = this.mountTable.resolveGuestPathForSlot(slotId);
      if (!liveGuestPath) {
        throw new ExplorationSlotError(
          'GRANT_REVOKED_DURING_CLONE',
          `Exploration slot "${slotId}" disappeared from DesiredMountTable before delivery`,
        );
      }
      record.guestPath = liveGuestPath;
      return toPublicSlotView(record);
    } catch (err) {
      // Fail-closed cleanup: unmount, permanently retire any allocated mountName/slotId, delete temp/slot dirs!
      if (mountedInTable && slotId) {
        this.mountTable.unregisterSlot(slotId);
      }
      if (mountName) {
        this.retiredMountNames.add(mountName.toLowerCase());
        this.mountTable.restoreRetiredMountNames([mountName]);
      }
      if (slotId) {
        this.retiredSlotIds.add(slotId);
        if (this.slots.has(slotId)) {
          const failed = this.slots.get(slotId)!;
          failed.status = 'revoked';
          failed.releaseReason = 'aborted_before_delivery';
          failed.updatedAt = this.now();
          try {
            this.persist();
          } catch {}
        }
      }

      if (stagingEnvelope) {
        try {
          await fs.promises.rm(stagingEnvelope, { recursive: true, force: true });
        } catch {}
      }
      if (movedToFinal && finalEnvelope) {
        try {
          await fs.promises.rm(finalEnvelope, { recursive: true, force: true });
        } catch {}
      }
      throw err;
    } finally {
      this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
      this.inFlightHarnesses.delete(reservationKey);
      if (taskId) {
        const nextCount = (this.inFlightByTask.get(taskId) ?? 1) - 1;
        if (nextCount <= 0) {
          this.inFlightByTask.delete(taskId);
        } else {
          this.inFlightByTask.set(taskId, nextCount);
        }
      }
    }
  }

  /**
   * Lists sanitized exploration slot views (ZERO `hostPath`).
   * Automatically sweeps expired active slots before returning.
   */
  listSlots(opts?: {
    status?: ExplorationSlotStatus | readonly ExplorationSlotStatus[];
    grantId?: string;
    taskId?: string;
    branchId?: string;
    harness?: string;
    includeInactive?: boolean;
  }): ExplorationSlotPublicView[] {
    this.expireStaleSlots();
    const statusFilter =
      opts?.status !== undefined
        ? new Set(Array.isArray(opts.status) ? opts.status : [opts.status])
        : opts?.includeInactive === true
          ? null
          : new Set<ExplorationSlotStatus>(['active', 'sealed']);

    const out: ExplorationSlotPublicView[] = [];
    for (const rec of this.slots.values()) {
      if (statusFilter && !statusFilter.has(rec.status)) continue;
      if (opts?.grantId && rec.sourceGrantId !== opts.grantId) continue;
      if (opts?.taskId && rec.taskId !== opts.taskId) continue;
      if (opts?.branchId && rec.branchId !== opts.branchId) continue;
      if (opts?.harness && rec.assignedHarness?.harness !== opts.harness) continue;
      out.push(toPublicSlotView(rec));
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  getSlot(slotId: string): ExplorationSlotPublicView | null {
    this.expireStaleSlots();
    const rec = this.slots.get(slotId);
    return rec ? toPublicSlotView(rec) : null;
  }

  /** Host-internal accessor for a slot's private work directory (NEVER expose to Guest/MCP). */
  getSlotHostDir(slotId: string): string | null {
    const rec = this.slots.get(slotId);
    return rec ? rec.hostSlotDir : null;
  }

  /**
   * Stage 7.3 P0-5: Persists a bidirectional mapping between a slot's sealed checkpoint ID
   * (`chk_*`) and the corresponding `ApfsFolderTimeMachine` snapshot ID (`snap_*`) so diffing
   * and multi-node merge can always recover the sealed directory even after rolling TimeMachine
   * snapshot pruning or restarts.
   */
  registerTimeMachineSnapshotAlias(
    slotId: string,
    checkpointId: string,
    tmSnapshotId: string,
  ): void {
    if (!SAFE_ID_RE.test(slotId) || !SAFE_ID_RE.test(checkpointId) || !SAFE_ID_RE.test(tmSnapshotId)) {
      throw new ExplorationSlotError(
        'INVALID_ARGUMENT',
        'registerTimeMachineSnapshotAlias requires valid safe ASCII slotId, checkpointId, and tmSnapshotId',
      );
    }
    if (!this.slots.has(slotId)) {
      throw new ExplorationSlotError('SLOT_NOT_FOUND', `Exploration slot not found: "${slotId}"`);
    }
    const existingIdx = this.snapshotAliases.findIndex(
      (a) =>
        a.slotId === slotId &&
        a.checkpointId === checkpointId &&
        a.tmSnapshotId === tmSnapshotId,
    );
    if (existingIdx !== -1) {
      return;
    }
    this.snapshotAliases.push({ slotId, checkpointId, tmSnapshotId });
    this.persist();
  }

  /**
   * Resolves a registered `(slotId, checkpointId, tmSnapshotId)` alias bidirectionally by
   * matching either `checkpointId` or `tmSnapshotId` (optionally scoped to `slotId`).
   */
  resolveTimeMachineSnapshotAlias(
    snapshotOrCheckpointId: string,
    slotId?: string,
  ): ExplorationSnapshotAlias | null {
    if (!SAFE_ID_RE.test(snapshotOrCheckpointId)) return null;
    if (slotId && SAFE_ID_RE.test(slotId)) {
      const scoped = this.snapshotAliases.find(
        (a) =>
          a.slotId === slotId &&
          (a.tmSnapshotId === snapshotOrCheckpointId || a.checkpointId === snapshotOrCheckpointId),
      );
      if (scoped) return { ...scoped };
    }
    const anyMatch = this.snapshotAliases.find(
      (a) =>
        a.tmSnapshotId === snapshotOrCheckpointId || a.checkpointId === snapshotOrCheckpointId,
    );
    return anyMatch ? { ...anyMatch } : null;
  }

  private getDirectCheckpointDataDir(slotId: string, checkpointId: string): string | null {
    if (!SAFE_ID_RE.test(slotId) || !SAFE_ID_RE.test(checkpointId)) return null;
    if (!this.slots.has(slotId)) return null;
    const dataDir = path.join(this.slotsDir, slotId, 'checkpoints', checkpointId, 'data');
    try {
      const st = fs.lstatSync(dataDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        return dataDir;
      }
    } catch {}
    return null;
  }

  /** Host-internal accessor for an immutable sealed checkpoint directory belonging to `slotId`. */
  getSealedCheckpointDir(slotId: string, checkpointId: string): string | null {
    const direct = this.getDirectCheckpointDataDir(slotId, checkpointId);
    if (direct) return direct;
    // Bidirectional alias resolution within `slotId` (`tmSnapshotId <-> checkpointId`)
    for (const alias of this.snapshotAliases) {
      if (alias.slotId !== slotId) continue;
      if (alias.tmSnapshotId === checkpointId) {
        const hit = this.getDirectCheckpointDataDir(slotId, alias.checkpointId);
        if (hit) return hit;
      } else if (alias.checkpointId === checkpointId) {
        const hit = this.getDirectCheckpointDataDir(slotId, alias.tmSnapshotId);
        if (hit) return hit;
      }
    }
    return null;
  }

  /**
   * Host-internal fallback resolver for sealed exploration checkpoints (`chk_*`) and aliased
   * `ApfsFolderTimeMachine` snapshot IDs (`snap_*`) stored inside `ExplorationSlotManager`
   * (bidirectional lookup). Strictly validates safe IDs and rejects symlinks.
   */
  findSealedCheckpointDir(snapshotOrCheckpointId: string, slotId?: string): string | null {
    if (!SAFE_ID_RE.test(snapshotOrCheckpointId)) return null;
    if (slotId && SAFE_ID_RE.test(slotId)) {
      const direct = this.getSealedCheckpointDir(slotId, snapshotOrCheckpointId);
      if (direct) return direct;
    }
    for (const candidateSlotId of this.slots.keys()) {
      const direct = this.getDirectCheckpointDataDir(candidateSlotId, snapshotOrCheckpointId);
      if (direct) return direct;
    }
    // Bidirectional alias lookup across all registered `(slotId, checkpointId <-> tmSnapshotId)` entries
    for (const alias of this.snapshotAliases) {
      if (alias.tmSnapshotId === snapshotOrCheckpointId) {
        const hit = this.getDirectCheckpointDataDir(alias.slotId, alias.checkpointId);
        if (hit) return hit;
      } else if (alias.checkpointId === snapshotOrCheckpointId) {
        const hit = this.getDirectCheckpointDataDir(alias.slotId, alias.tmSnapshotId);
        if (hit) return hit;
      }
    }
    return null;
  }

  /**
   * Stage 7.3 P0-5: Verifies against actual files on disk whether `slotId`'s working directory
   * has uncommitted changes relative to its isolated `baseline-manifest.json` (or last seal when
   * `opts.since === 'last_seal'`). Used by host cleanup before pruning an "empty" branch.
   *
   * Fail-closed: if `workDir` or the baseline manifest is missing, unreadable, symlinked, or
   * mismatched, returns `true` so callers NEVER auto-prune a slot whose cleanliness cannot be proven.
   */
  async hasUncommittedChanges(
    slotId: string,
    opts?: { since?: 'baseline' | 'last_seal' },
  ): Promise<boolean> {
    const rec = this.slots.get(slotId);
    if (!rec) {
      throw new ExplorationSlotError('SLOT_NOT_FOUND', `Exploration slot not found: "${slotId}"`);
    }
    try {
      const summary = await this.inspectSlotChanges(slotId, opts);
      return summary.changedFileCount > 0;
    } catch {
      // Fail-closed: unknown/unverifiable directory state MUST NOT be treated as empty
      return true;
    }
  }

  /** Verifies that a slot lease is currently active, unrevoked, unexpired, and mounted. */
  validateSlotLease(
    slotId: string,
    slotLeaseId: string,
  ): { valid: boolean; reason?: string; slot?: ExplorationSlotPublicView } {
    this.expireStaleSlots();
    const rec = this.slots.get(slotId);
    if (!rec) {
      return { valid: false, reason: `Slot "${slotId}" not found` };
    }
    if (rec.status !== 'active') {
      return { valid: false, reason: `Slot "${slotId}" is not active (status=${rec.status})` };
    }
    if (rec.slotLeaseId !== slotLeaseId) {
      return { valid: false, reason: `Slot lease mismatch for "${slotId}"` };
    }
    const revokedGen = this.revokedGrantGenerations.get(rec.sourceGrantId);
    if (revokedGen !== undefined && revokedGen >= rec.grantGeneration) {
      return { valid: false, reason: `Grant "${rec.sourceGrantId}" was revoked` };
    }
    if (!this.mountTable.resolveGuestPathForSlot(slotId)) {
      return { valid: false, reason: `Slot "${slotId}" is no longer mounted in DesiredMountTable` };
    }
    return { valid: true, slot: toPublicSlotView(rec) };
  }

  /**
   * Computes exact file changes inside `slotId` against THIS slot's OWN isolated baseline
   * keyed by `(sourceGrantId, branchId, slotId)`. Never cross-contaminates baselines across
   * concurrent branches or Harnesses.
   */
  async inspectSlotChanges(
    slotId: string,
    opts?: { since?: 'baseline' | 'last_seal' },
  ): Promise<SlotChangesSummary> {
    const rec = this.slots.get(slotId);
    if (!rec) {
      throw new ExplorationSlotError('SLOT_NOT_FOUND', `Exploration slot not found: "${slotId}"`);
    }
    const comparedAgainst = opts?.since === 'last_seal' && rec.lastSealedNodeId ? 'last_seal' : 'baseline';
    const manifestPath =
      comparedAgainst === 'last_seal' && rec.lastSealedNodeId
        ? path.join(this.slotsDir, slotId, 'checkpoints', rec.lastSealedNodeId, 'manifest.json')
        : path.join(this.slotsDir, slotId, 'baseline-manifest.json');

    const baselineManifest = readStrictJson0600<PersistedSlotManifest>(
      manifestPath,
      MAX_MANIFEST_BYTES,
    );
    if (
      !baselineManifest ||
      baselineManifest.slotId !== rec.slotId ||
      baselineManifest.branchId !== rec.branchId ||
      baselineManifest.sourceGrantId !== rec.sourceGrantId
    ) {
      throw new ExplorationSlotError(
        'INVALID_STORE',
        `Isolated baseline manifest missing or mismatched for slot "${slotId}"`,
      );
    }

    const workDir = this.verifyNonSymlinkDir(rec.hostSlotDir);
    const currentScan = scanDirectoryToManifest(workDir);
    const diff = diffManifests(baselineManifest.entries, currentScan.entries);
    const changedFileCount = diff.added.length + diff.modified.length + diff.deleted.length;
    const inspectedAt = this.now();

    if (comparedAgainst === 'baseline' && rec.changedFileCount !== changedFileCount) {
      rec.changedFileCount = changedFileCount;
      rec.updatedAt = inspectedAt;
      this.persist();
    }

    return {
      slotId: rec.slotId,
      branchId: rec.branchId,
      sourceGrantId: rec.sourceGrantId,
      mountName: rec.mountName,
      guestPath: rec.guestPath,
      baselineSnapshotId: rec.baselineSnapshotId,
      comparedAgainst,
      added: diff.added,
      modified: diff.modified,
      deleted: diff.deleted,
      changedFileCount,
      skippedGit: diff.skippedGit,
      inspectedAt,
    };
  }

  /**
   * Seals an immutable checkpoint of `slotId`'s current directory contents under
   * `<slotsDir>/<slotId>/checkpoints/<checkpointId>/` without touching any other slot or live grant.
   *
   * Stage 7.3 P0-5: Allows safe host-side sealing of `'expired'` slots whose private work
   * directory still exists and whose source grant has NOT been revoked/disabled — preserving
   * uncommitted edits while keeping the expired slot strictly unmounted from Guest VirtioFS
   * (NEVER re-expanding Guest access or re-activating an expired lease).
   */
  async sealSlotCheckpoint(
    slotId: string,
    label: string,
    opts?: { agent?: AgentSessionIdentity },
  ): Promise<SealSlotCheckpointResult> {
    this.expireStaleSlots();
    const rec = this.slots.get(slotId);
    if (!rec) {
      throw new ExplorationSlotError('SLOT_NOT_FOUND', `Exploration slot not found: "${slotId}"`);
    }
    if (rec.status !== 'active' && rec.status !== 'sealed' && rec.status !== 'expired') {
      throw new ExplorationSlotError(
        'SLOT_NOT_ACTIVE',
        `Cannot seal checkpoint on exploration slot "${slotId}" with status "${rec.status}"`,
      );
    }

    // Fail-closed if source grant has been revoked since creation
    const revokedGen = this.revokedGrantGenerations.get(rec.sourceGrantId);
    if (revokedGen !== undefined && revokedGen >= rec.grantGeneration) {
      throw new ExplorationSlotError(
        'SLOT_NOT_ACTIVE',
        `Cannot seal checkpoint: source grant "${rec.sourceGrantId}" was revoked`,
      );
    }
    if (this.defaultResolveGrant) {
      const fresh = this.defaultResolveGrant(rec.sourceGrantId);
      if (!fresh || !fresh.enabled) {
        throw new ExplorationSlotError(
          'SLOT_NOT_ACTIVE',
          `Cannot seal checkpoint: source grant "${rec.sourceGrantId}" is no longer enabled`,
        );
      }
    }

    const workDir = this.verifyNonSymlinkDir(rec.hostSlotDir);
    const baselineManifest = readStrictJson0600<PersistedSlotManifest>(
      path.join(this.slotsDir, slotId, 'baseline-manifest.json'),
      MAX_MANIFEST_BYTES,
    );
    if (!baselineManifest || baselineManifest.slotId !== rec.slotId) {
      throw new ExplorationSlotError(
        'INVALID_STORE',
        `Baseline manifest missing or mismatched for slot "${slotId}"`,
      );
    }

    const sealedAt = this.now();
    const checkpointId = `chk_${sealedAt}_${crypto.randomBytes(4).toString('hex')}`;
    const cleanLabel = sanitizeTrajectoryText(label, 160) || `封存点 ${checkpointId}`;
    const checkpointsRoot = ensurePrivateUserDir(path.join(this.slotsDir, slotId, 'checkpoints'));
    const stagingCheckpointDir = ensurePrivateUserDir(
      path.join(checkpointsRoot, `.staging-${checkpointId}`),
    );
    const stagingDataDir = path.join(stagingCheckpointDir, 'data');
    const finalCheckpointDir = path.join(checkpointsRoot, checkpointId);

    try {
      const method = await this.cloneIntoWorkDir(
        rec.sourceGrantId,
        workDir,
        stagingDataDir,
        undefined,
        this.cloneDir,
      );
      const sealedScan = scanDirectoryToManifest(stagingDataDir);
      const diff = diffManifests(baselineManifest.entries, sealedScan.entries);

      const sealedManifest: PersistedSlotManifest = {
        version: 1,
        slotId: rec.slotId,
        branchId: rec.branchId,
        sourceGrantId: rec.sourceGrantId,
        capturedAt: sealedAt,
        entries: sealedScan.entries,
      };
      writeAtomicJson0600(
        path.join(stagingCheckpointDir, 'manifest.json'),
        sealedManifest,
        MAX_MANIFEST_BYTES,
      );
      const safeAgent = sanitizeAgentSessionIdentity(opts?.agent ?? rec.assignedHarness);
      writeAtomicJson0600(
        path.join(stagingCheckpointDir, 'meta.json'),
        {
          version: 1,
          checkpointId,
          slotId: rec.slotId,
          branchId: rec.branchId,
          sourceGrantId: rec.sourceGrantId,
          label: cleanLabel,
          sealedAt,
          fileCount: sealedScan.fileCount,
          totalBytes: sealedScan.totalBytes,
          method,
          ...(safeAgent ? { agent: safeAgent } : {}),
        },
        64 * 1024,
      );

      fs.renameSync(stagingCheckpointDir, finalCheckpointDir);

      rec.lastSealedNodeId = checkpointId;
      rec.changedFileCount = diff.added.length + diff.modified.length + diff.deleted.length;
      rec.updatedAt = sealedAt;
      this.persist();

      return {
        checkpointId,
        snapshotId: checkpointId,
        slotId: rec.slotId,
        branchId: rec.branchId,
        sourceGrantId: rec.sourceGrantId,
        mountName: rec.mountName,
        guestPath: rec.guestPath,
        label: cleanLabel,
        sealedAt,
        fileCount: sealedScan.fileCount,
        totalBytes: sealedScan.totalBytes,
        method,
        diff,
        slot: toPublicSlotView(rec),
      };
    } catch (err) {
      try {
        await fs.promises.rm(stagingCheckpointDir, { recursive: true, force: true });
      } catch {}
      throw err;
    }
  }

  /**
   * Immediately revokes all active/sealed slots derived from `grantId`, invalidates their leases,
   * unmounts them from `DesiredMountTable`, permanently retires their `mountName`s, and advances
   * `grantGeneration` so any in-flight clones fail closed.
   */
  revokeSlotsForGrant(
    grantId: string,
    newGrantGeneration?: number,
    reason = 'source_grant_revoked_or_downgraded',
  ): RevokeGrantSlotsResult {
    const mountRes = this.mountTable.revokeSlotsByGrant(grantId, newGrantGeneration);
    const effectiveGrantGen = mountRes.snapshot.grantGeneration;
    this.revokedGrantGenerations.set(
      grantId,
      Math.max(this.revokedGrantGenerations.get(grantId) ?? 0, effectiveGrantGen),
    );

    const revokedSlotIds: string[] = [];
    const revokedMountNames: string[] = [];
    const ts = this.now();
    const cleanReason = sanitizeTrajectoryText(reason, 200) || 'source_grant_revoked';

    for (const rec of this.slots.values()) {
      if (rec.sourceGrantId !== grantId) continue;
      if (rec.status === 'active' || rec.status === 'sealed') {
        rec.status = 'revoked';
        rec.releaseReason = cleanReason;
        rec.updatedAt = ts;
        rec.mountGeneration = mountRes.snapshot.mountGeneration;
        this.retiredMountNames.add(rec.mountName.toLowerCase());
        this.retiredSlotIds.add(rec.slotId);
        revokedSlotIds.push(rec.slotId);
        revokedMountNames.push(rec.mountName);
      }
    }

    for (const removed of mountRes.removed) {
      this.retiredMountNames.add(removed.mountName.toLowerCase());
      if (removed.slotId) {
        this.retiredSlotIds.add(removed.slotId);
      }
    }
    this.mountTable.restoreRetiredMountNames(this.retiredMountNames);
    this.persist();

    return {
      grantId,
      grantGeneration: effectiveGrantGen,
      mountGeneration: mountRes.snapshot.mountGeneration,
      revokedSlotIds,
      revokedMountNames,
      mountTableSnapshot: mountRes.snapshot,
    };
  }

  /**
   * Releases an exploration slot, removes it from `DesiredMountTable`, preserves its final
   * `lastSealedNodeId` reference, and permanently retires its `mountName` (never reused).
   */
  releaseSlot(
    slotId: string,
    reason = 'released_by_caller',
    opts?: { removeWorkDir?: boolean },
  ): ReleaseSlotResult {
    const rec = this.slots.get(slotId);
    if (!rec) {
      throw new ExplorationSlotError('SLOT_NOT_FOUND', `Exploration slot not found: "${slotId}"`);
    }

    const unmountRes = this.mountTable.unregisterSlot(slotId);
    this.retiredMountNames.add(rec.mountName.toLowerCase());
    this.retiredSlotIds.add(rec.slotId);
    this.mountTable.restoreRetiredMountNames([rec.mountName]);

    if (rec.status === 'active' || rec.status === 'sealed') {
      rec.status = 'released';
      rec.releaseReason = sanitizeTrajectoryText(reason, 200) || 'released';
      rec.updatedAt = this.now();
      rec.mountGeneration = unmountRes.snapshot.mountGeneration;
    }

    if (opts?.removeWorkDir === true) {
      try {
        const workSt = fs.lstatSync(rec.hostSlotDir);
        if (!workSt.isSymbolicLink() && workSt.isDirectory()) {
          fs.rmSync(rec.hostSlotDir, { recursive: true, force: true });
        }
      } catch {}
    }

    this.persist();
    return {
      slot: toPublicSlotView(rec),
      mountGeneration: unmountRes.snapshot.mountGeneration,
      mountTableSnapshot: unmountRes.snapshot,
    };
  }

  /** Expires any active slots past `expiresAt`, unmounting and retiring their mountNames. */
  expireStaleSlots(): ExplorationSlotPublicView[] {
    const nowTs = this.now();
    const expired: ExplorationSlotPublicView[] = [];
    let mutated = false;

    for (const rec of this.slots.values()) {
      if (rec.status !== 'active') continue;
      if (nowTs < rec.expiresAt) continue;

      const unmountRes = this.mountTable.unregisterSlot(rec.slotId);
      rec.status = 'expired';
      rec.releaseReason = 'lease_ttl_expired';
      rec.updatedAt = nowTs;
      rec.mountGeneration = unmountRes.snapshot.mountGeneration;
      this.retiredMountNames.add(rec.mountName.toLowerCase());
      this.retiredSlotIds.add(rec.slotId);
      expired.push(toPublicSlotView(rec));
      mutated = true;
    }

    if (mutated) {
      this.mountTable.restoreRetiredMountNames(this.retiredMountNames);
      this.persist();
    }
    return expired;
  }

  private getActiveRecords(): ExplorationSlotRecord[] {
    const out: ExplorationSlotRecord[] = [];
    for (const rec of this.slots.values()) {
      if (rec.status === 'active') out.push(rec);
    }
    return out;
  }

  private resolveSlotTtlMs(requested?: number): number {
    if (requested === undefined) return this.policy.defaultSlotTtlMs;
    if (!Number.isFinite(requested) || requested < MIN_SLOT_TTL_MS || requested > MAX_SLOT_TTL_MS) {
      throw new ExplorationSlotError(
        'INVALID_ARGUMENT',
        `ttlMs must be between ${MIN_SLOT_TTL_MS}ms and ${MAX_SLOT_TTL_MS}ms`,
      );
    }
    return Math.floor(requested);
  }

  private allocateUniqueSlotId(): string {
    for (let i = 0; i < 10_000; i += 1) {
      const candidate = `slot_${crypto.randomBytes(5).toString('hex')}`;
      if (!this.slots.has(candidate) && !this.retiredSlotIds.has(candidate)) {
        return candidate;
      }
    }
    throw new ExplorationSlotError('INVALID_STORE', 'Unable to allocate unique slotId');
  }

  private allocateBranchId(): string {
    const seq = this.nextBranchSeq;
    this.nextBranchSeq += 1;
    return `br_exp_${String(seq).padStart(4, '0')}_${crypto.randomBytes(3).toString('hex')}`;
  }

  private verifyNonSymlinkDir(dirPath: string): string {
    const resolved = path.resolve(dirPath);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(resolved);
    } catch {
      throw new ExplorationSlotError(
        'CLONE_FAILED',
        `Directory does not exist or cannot be accessed: ${resolved}`,
      );
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ExplorationSlotError(
        'SYMLINK_ESCAPE',
        `Refusing symlink or non-directory path: ${resolved}`,
      );
    }
    return fs.realpathSync(resolved);
  }

  private async cloneIntoWorkDir(
    sourceGrantId: string,
    sourceDir: string,
    dstWorkDir: string,
    baseSnapshotId?: string,
    customClone?: SlotCloneFn,
  ): Promise<'apfs_clonefile' | 'copy_fallback'> {
    if (customClone) {
      const res = await customClone(sourceDir, dstWorkDir);
      // Verify custom clone created a real non-symlink directory
      this.verifyNonSymlinkDir(dstWorkDir);
      return res === 'apfs_clonefile' ? 'apfs_clonefile' : 'copy_fallback';
    }

    if (this.timeMachine && baseSnapshotId) {
      const materialized = await this.timeMachine.materializeSnapshotToDraftDir(
        sourceGrantId,
        baseSnapshotId,
        dstWorkDir,
      );
      return materialized.method;
    }

    // Try native APFS `batonpass-clone` binary first if present
    try {
      const binSt = fs.lstatSync(this.cloneBinaryPath);
      if (!binSt.isSymbolicLink() && binSt.isFile()) {
        await execCloneBinary(this.cloneBinaryPath, sourceDir, dstWorkDir);
        this.verifyNonSymlinkDir(dstWorkDir);
        return 'apfs_clonefile';
      }
    } catch {
      try {
        fs.rmSync(dstWorkDir, { recursive: true, force: true });
      } catch {}
    }

    // Safe non-symlink recursive copy fallback
    copyDirectoryTreeSafe(sourceDir, dstWorkDir, dstWorkDir);
    return 'copy_fallback';
  }

  private loadAndRecoverFromDisk(rehydrateActiveMounts: boolean): void {
    // 1. Clean up any orphan `.staging-*` directories left by a previous mid-clone crash
    try {
      const dirSt = fs.lstatSync(this.slotsDir);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
        throw new ExplorationSlotError(
          'INVALID_STORE',
          `Refusing unsafe exploration-slots directory: ${this.slotsDir}`,
        );
      }
      const uid = currentUid();
      if (uid !== null && (dirSt.uid !== uid || (dirSt.mode & 0o077) !== 0)) {
        throw new ExplorationSlotError(
          'INVALID_STORE',
          `Exploration-slots directory has unsafe ownership/mode: ${this.slotsDir}`,
        );
      }
      for (const name of fs.readdirSync(this.slotsDir)) {
        if (name.startsWith('.staging-')) {
          try {
            fs.rmSync(path.join(this.slotsDir, name), { recursive: true, force: true });
          } catch {}
        }
      }
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return;
      }
      throw err;
    }

    // 2. Load registry.json strictly (`0o600`, `O_NOFOLLOW`)
    const persisted = readStrictJson0600<PersistedExplorationSlotsFile>(
      this.registryPath,
      MAX_REGISTRY_BYTES,
    );
    if (!persisted) return;

    if (
      typeof persisted !== 'object' ||
      persisted.version !== 1 ||
      !Array.isArray(persisted.slots) ||
      !persisted.policy ||
      typeof persisted.policy !== 'object'
    ) {
      throw new ExplorationSlotError(
        'INVALID_STORE',
        `Exploration-slot registry schema validation failed: ${this.registryPath}`,
      );
    }

    this.policy = validateAndMergePolicy(DEFAULT_EXPLORATION_POLICY, persisted.policy);
    if (typeof persisted.nextBranchSeq === 'number' && Number.isSafeInteger(persisted.nextBranchSeq) && persisted.nextBranchSeq >= 1) {
      this.nextBranchSeq = persisted.nextBranchSeq;
    }
    if (Array.isArray(persisted.retiredMountNames)) {
      for (const name of persisted.retiredMountNames) {
        if (typeof name === 'string' && name.trim()) {
          this.retiredMountNames.add(name.trim().toLowerCase());
        }
      }
    }
    if (Array.isArray(persisted.retiredSlotIds)) {
      for (const sid of persisted.retiredSlotIds) {
        if (typeof sid === 'string' && sid.trim()) {
          this.retiredSlotIds.add(sid.trim());
        }
      }
    }
    if (persisted.taskBranchCounts && typeof persisted.taskBranchCounts === 'object') {
      for (const [tid, count] of Object.entries(persisted.taskBranchCounts)) {
        if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
          this.taskBranchCounts.set(tid, count);
        }
      }
    }
    if (persisted.revokedGrantGenerations && typeof persisted.revokedGrantGenerations === 'object') {
      for (const [gid, gen] of Object.entries(persisted.revokedGrantGenerations)) {
        if (typeof gen === 'number' && Number.isSafeInteger(gen) && gen >= 0) {
          this.revokedGrantGenerations.set(gid, gen);
        }
      }
    }
    if (Array.isArray(persisted.snapshotAliases)) {
      for (const item of persisted.snapshotAliases) {
        if (
          item &&
          typeof item === 'object' &&
          typeof item.slotId === 'string' &&
          typeof item.checkpointId === 'string' &&
          typeof item.tmSnapshotId === 'string' &&
          SAFE_ID_RE.test(item.slotId) &&
          SAFE_ID_RE.test(item.checkpointId) &&
          SAFE_ID_RE.test(item.tmSnapshotId)
        ) {
          this.snapshotAliases.push({
            slotId: item.slotId,
            checkpointId: item.checkpointId,
            tmSnapshotId: item.tmSnapshotId,
          });
        }
      }
    }

    const nowTs = this.now();
    let mutatedOnRecovery = false;

    for (const raw of persisted.slots) {
      if (!raw || typeof raw !== 'object' || typeof raw.slotId !== 'string') continue;
      const rec = cloneSlotRecord(raw);
      this.slots.set(rec.slotId, rec);

      if (rec.status !== 'active') {
        this.retiredMountNames.add(rec.mountName.toLowerCase());
        this.retiredSlotIds.add(rec.slotId);
        continue;
      }

      // Active slot recovery checks
      if (nowTs >= rec.expiresAt) {
        rec.status = 'expired';
        rec.releaseReason = 'lease_ttl_expired_on_restart';
        rec.updatedAt = nowTs;
        this.retiredMountNames.add(rec.mountName.toLowerCase());
        this.retiredSlotIds.add(rec.slotId);
        mutatedOnRecovery = true;
        continue;
      }

      const revokedGen = this.revokedGrantGenerations.get(rec.sourceGrantId);
      if (revokedGen !== undefined && revokedGen >= rec.grantGeneration) {
        rec.status = 'revoked';
        rec.releaseReason = 'source_grant_revoked_before_restart';
        rec.updatedAt = nowTs;
        this.retiredMountNames.add(rec.mountName.toLowerCase());
        this.retiredSlotIds.add(rec.slotId);
        mutatedOnRecovery = true;
        continue;
      }

      if (this.defaultResolveGrant) {
        const fresh = this.defaultResolveGrant(rec.sourceGrantId);
        if (!fresh || !fresh.enabled) {
          rec.status = 'revoked';
          rec.releaseReason = 'source_grant_unavailable_on_restart';
          rec.updatedAt = nowTs;
          this.retiredMountNames.add(rec.mountName.toLowerCase());
          this.retiredSlotIds.add(rec.slotId);
          mutatedOnRecovery = true;
          continue;
        }
      }

      if (rehydrateActiveMounts && !this.mountTable.getEntryBySlotId(rec.slotId)) {
        try {
          const mounted = this.mountTable.registerExploreSlot({
            mountName: rec.mountName,
            hostPath: rec.hostSlotDir,
            readOnly: false,
            slotId: rec.slotId,
            grantId: rec.sourceGrantId,
            branchId: rec.branchId,
            grantGeneration: Math.max(rec.grantGeneration, this.mountTable.getGrantGeneration()),
          });
          rec.guestPath = mounted.publicView.guestPath;
          rec.mountGeneration = mounted.snapshot.mountGeneration;
        } catch {
          rec.status = 'revoked';
          rec.releaseReason = 'slot_dir_invalid_on_restart';
          rec.updatedAt = nowTs;
          this.retiredMountNames.add(rec.mountName.toLowerCase());
          this.retiredSlotIds.add(rec.slotId);
          mutatedOnRecovery = true;
        }
      }
    }

    this.mountTable.restoreRetiredMountNames(this.retiredMountNames);
    if (mutatedOnRecovery) {
      this.persist();
    }
  }

  private persist(): void {
    ensurePrivateUserDir(this.slotsDir);
    const data: PersistedExplorationSlotsFile = {
      version: 1,
      nextBranchSeq: this.nextBranchSeq,
      policy: { ...this.policy },
      retiredMountNames: [...this.retiredMountNames].sort(),
      retiredSlotIds: [...this.retiredSlotIds].sort(),
      taskBranchCounts: Object.fromEntries(this.taskBranchCounts.entries()),
      revokedGrantGenerations: Object.fromEntries(this.revokedGrantGenerations.entries()),
      ...(this.snapshotAliases.length > 0
        ? { snapshotAliases: this.snapshotAliases.map((a) => ({ ...a })) }
        : {}),
      slots: [...this.slots.values()].map(cloneSlotRecord),
    };
    writeAtomicJson0600(this.registryPath, data, MAX_REGISTRY_BYTES);
  }
}
