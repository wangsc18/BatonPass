/**
 * Stage 7 · Unified Generation-Monotonic VirtioFS Desired Mount Table (`DesiredMountTable`).
 *
 * Implements Codex §1 P0 guardrails (`HARNESS_OF_HARNESSES_LANDING_REVIEW.md` §1):
 * - Single authoritative desired mount table unifying `system_tools` (`BatonPass Tools`),
 *   `system_inbox` (`BatonPass Inbox`), `user_share` (human-authorized folders),
 *   `explore_slot` (`bp-slot-<shortId>`), and `merge_slot` (`bp-merge-<shortId>`).
 * - Adding/removing exploration or merge slots NEVER crowds out `user_share` / system mounts,
 *   and updating `user_share` grants NEVER crowds out active exploration or merge slots.
 * - Strictly monotonic `mountGeneration` and `grantGeneration` with out-of-order rejection
 *   (`shouldApplyGeneration` / `applyRemoteAck`): older generations NEVER overwrite newer ones.
 * - Opaque short ASCII slot mount IDs (`bp-slot-<shortId>`, `bp-merge-<shortId>`) recorded into
 *   `retiredMountNames` on unregistration and NEVER reused.
 * - Rejects symlink escapes, parent/child path overlaps, exposure of workspace/staging roots or
 *   their ancestors as `user_share`, and reserved system name / slot prefix collisions.
 * - Strictly separates host wire shares (`toVmHostShares()`) from sanitized public views
 *   (`toPublicViews()` — ZERO `hostPath`, strictly `guestPath`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActiveVmFolderShare,
  DesiredMountEntry,
  DesiredMountKind,
  DesiredMountPublicEntry,
  DesiredMountTableSnapshot,
} from '@batonpass/protocol';
import { GUEST_SHARED_FILES_ROOT } from './folder-handoff.js';
import {
  isReservedSystemMountName,
  RESERVED_SYSTEM_MOUNT_NAMES,
  sanitizeMountName,
  validateHostFolderForGrant,
} from './folder-sandbox.js';

export const SLOT_MOUNT_PREFIX = 'bp-slot-';
export const MERGE_SLOT_MOUNT_PREFIX = 'bp-merge-';
export const SYSTEM_TOOLS_MOUNT_NAME = 'BatonPass Tools';
export const SYSTEM_INBOX_MOUNT_NAME = 'BatonPass Inbox';

const IS_CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const OPAQUE_EXPLORE_SLOT_RE = /^bp-slot-[a-z0-9]{4,24}$/;
const OPAQUE_MERGE_SLOT_RE = /^bp-merge-[a-z0-9]{4,24}$/;
const SAFE_SLOT_ID_RE = /^[a-zA-Z0-9_-]{2,80}$/;
const MAX_MOUNT_NAME_CHARS = 120;

const BLOCKED_SLOT_SYSTEM_TREES = [
  '/System',
  '/Library',
  '/Applications',
  '/etc',
  '/private/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/dev',
  '/cores',
  '/opt',
  '/private/var/db',
  '/private/var/root',
  '/private/var/log',
  '/private/var/run',
];

const SENSITIVE_SLOT_HOME_REL_PATHS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  path.join('.config', 'gcloud'),
  path.join('Library', 'Keychains'),
  path.join('Library', 'Safari'),
  path.join('Library', 'Messages'),
  path.join('Library', 'Mail'),
  path.join('Library', 'Cookies'),
  path.join('Library', 'Application Support', 'Google', 'Chrome'),
  path.join('Library', 'Application Support', 'Arc'),
  path.join('Library', 'Application Support', 'BatonPass'),
];

const DEFAULT_PROTECTED_HOME_REL_ROOTS = [
  '.batonpass',
  path.join('.batonpass', 'exploration-slots'),
  path.join('.batonpass', 'merge-staging'),
  path.join('.batonpass', 'drafts'),
  path.join('.batonpass', 'snapshots'),
];

export type MountTableErrorCode =
  | 'INVALID_MOUNT_NAME'
  | 'RESERVED_MOUNT_NAME'
  | 'RETIRED_MOUNT_NAME'
  | 'DUPLICATE_MOUNT_NAME'
  | 'DUPLICATE_SLOT_ID'
  | 'INVALID_SLOT_ID'
  | 'INVALID_HOST_PATH'
  | 'SYMLINK_ESCAPE'
  | 'FORBIDDEN_HOST_PATH'
  | 'UNSAFE_STORAGE_PATH'
  | 'PATH_OVERLAP'
  | 'PROTECTED_ROOT_OVERLAP'
  | 'STALE_GENERATION'
  | 'INVALID_GENERATION';

export class MountTableError extends Error {
  readonly code: MountTableErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: MountTableErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MountTableError';
    this.code = code;
    this.details = details;
  }
}

export interface DesiredMountTableOptions {
  /** Override `$HOME` directory for `folder-sandbox` checks (primarily for tests). */
  homeDir?: string;
  /**
   * Host directories (exploration slot root, merge staging root, drafts root, etc.) that MUST NEVER
   * be exposed as `user_share` (neither exact, descendant, nor ancestor) and MUST NOT be mounted
   * directly as a whole slot root.
   */
  protectedRoots?: readonly string[];
  /** Optional initial read-only `BatonPass Tools` host directory. */
  systemToolsPath?: string;
  /** Optional initial `BatonPass Inbox` host directory. */
  systemInboxPath?: string;
  /** Initial monotonic `mountGeneration` (default 0). */
  initialMountGeneration?: number;
  /** Initial monotonic `grantGeneration` (default 0). */
  initialGrantGeneration?: number;
  /** Injectable wall-clock for deterministic tests. */
  now?: () => number;
}

export interface UserShareMountInput {
  mountName: string;
  hostPath: string;
  readOnly: boolean;
  grantId?: string;
}

export interface RegisterSlotMountInput {
  /** Optional explicit opaque ASCII mount name (`bp-slot-<shortId>` / `bp-merge-<shortId>`). Auto-allocated if omitted. */
  mountName?: string;
  hostPath: string;
  readOnly?: boolean;
  slotId: string;
  grantId?: string;
  branchId?: string;
  grantGeneration?: number;
}

export interface RemoteAckResult {
  accepted: boolean;
  stale: boolean;
  generation: number;
  lastAckedGeneration: number;
  mountGeneration: number;
  synced: boolean;
  reason?: string;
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

function isMacOsStandardRootSymlink(absPrefix: string): boolean {
  if (process.platform !== 'darwin') return false;
  return absPrefix === '/var' || absPrefix === '/tmp' || absPrefix === '/etc';
}

function isLibraryCachesPath(p: string, homeReal: string): boolean {
  const normalized = path.resolve(p).replace(/\\/g, '/').toLowerCase();
  const homeCaches = path.resolve(homeReal, 'Library', 'Caches').replace(/\\/g, '/').toLowerCase();
  return (
    normalized === homeCaches ||
    normalized.startsWith(`${homeCaches}/`) ||
    /(^|\/)library\/caches(\/|$)/i.test(normalized)
  );
}

/**
 * Verifies that `rawHostPath` is an existing real directory with NO symlink leaf and NO
 * non-OS symlink component along its path (preventing symlink-escape attacks).
 * Returns the canonical `realpathSync` path.
 */
function resolveStrictNoSymlinkDir(rawHostPath: string): string {
  if (typeof rawHostPath !== 'string' || rawHostPath.trim().length === 0 || rawHostPath.includes('\0')) {
    throw new MountTableError(
      'INVALID_HOST_PATH',
      'Mount hostPath must be a non-empty absolute path without NUL characters',
    );
  }
  const trimmed = rawHostPath.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new MountTableError('INVALID_HOST_PATH', `Mount hostPath must be absolute: "${trimmed}"`);
  }
  const resolved = path.resolve(trimmed);

  // 1. Check leaf itself via lstatSync (rejects direct symlink immediately)
  let leafSt: fs.Stats;
  try {
    leafSt = fs.lstatSync(resolved);
  } catch {
    throw new MountTableError('INVALID_HOST_PATH', `Mount host directory does not exist: "${resolved}"`);
  }
  if (leafSt.isSymbolicLink()) {
    throw new MountTableError(
      'SYMLINK_ESCAPE',
      `Refusing symlink mount directory: "${resolved}"`,
    );
  }
  if (!leafSt.isDirectory()) {
    throw new MountTableError(
      'INVALID_HOST_PATH',
      `Mount host path is not a directory: "${resolved}"`,
    );
  }

  // 2. Walk every path prefix from `/` to reject intermediate symlink escapes
  const parts = resolved.split(path.sep).filter((seg) => seg.length > 0);
  let cur: string = path.sep;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]!);
    let segSt: fs.Stats;
    try {
      segSt = fs.lstatSync(cur);
    } catch {
      throw new MountTableError('INVALID_HOST_PATH', `Cannot inspect mount path component: "${cur}"`);
    }
    if (segSt.isSymbolicLink()) {
      if (i === 0 && isMacOsStandardRootSymlink(cur)) {
        continue;
      }
      throw new MountTableError(
        'SYMLINK_ESCAPE',
        `Refusing mount directory traversing symlink component "${cur}"`,
      );
    }
  }

  // 3. Resolve canonical realpath and verify final target is a real non-symlink directory
  let canonical: string;
  try {
    canonical = fs.realpathSync(resolved);
    const canonSt = fs.lstatSync(canonical);
    if (canonSt.isSymbolicLink() || !canonSt.isDirectory()) {
      throw new MountTableError(
        'SYMLINK_ESCAPE',
        `Canonical mount path is not a real directory: "${canonical}"`,
      );
    }
  } catch (err) {
    if (err instanceof MountTableError) throw err;
    throw new MountTableError('INVALID_HOST_PATH', `Cannot canonicalize mount path: "${resolved}"`);
  }

  return canonical;
}

export function isReservedSlotMountPrefix(name: string): boolean {
  if (typeof name !== 'string') return false;
  const lower = name.trim().toLowerCase();
  return lower.startsWith(SLOT_MOUNT_PREFIX) || lower.startsWith(MERGE_SLOT_MOUNT_PREFIX);
}

export function isSystemOrSlotReservedMountName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (isReservedSystemMountName(name)) return true;
  if (isReservedSlotMountPrefix(name)) return true;
  const sanitized = sanitizeMountName(name);
  return isReservedSystemMountName(sanitized) || isReservedSlotMountPrefix(sanitized);
}

export function isValidOpaqueSlotMountName(
  mountName: string,
  kind: 'explore_slot' | 'merge_slot',
): boolean {
  if (typeof mountName !== 'string') return false;
  return kind === 'explore_slot'
    ? OPAQUE_EXPLORE_SLOT_RE.test(mountName)
    : OPAQUE_MERGE_SLOT_RE.test(mountName);
}

export function buildGuestMountPath(mountName: string): string {
  return `${GUEST_SHARED_FILES_ROOT}/${mountName}`;
}

function validateBaseMountNameChars(mountName: string): string {
  if (typeof mountName !== 'string') {
    throw new MountTableError('INVALID_MOUNT_NAME', 'mountName must be a string');
  }
  const trimmed = mountName.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_MOUNT_NAME_CHARS ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new MountTableError('INVALID_MOUNT_NAME', `Invalid mountName: "${mountName}"`);
  }
  return trimmed;
}

function cloneEntry(entry: DesiredMountEntry): DesiredMountEntry {
  return {
    mountName: entry.mountName,
    hostPath: entry.hostPath,
    readOnly: entry.readOnly,
    kind: entry.kind,
    ...(entry.grantId !== undefined ? { grantId: entry.grantId } : {}),
    ...(entry.branchId !== undefined ? { branchId: entry.branchId } : {}),
    ...(entry.slotId !== undefined ? { slotId: entry.slotId } : {}),
    ...(entry.grantGeneration !== undefined ? { grantGeneration: entry.grantGeneration } : {}),
  };
}

function toPublicEntry(entry: DesiredMountEntry): DesiredMountPublicEntry {
  return {
    mountName: entry.mountName,
    guestPath: buildGuestMountPath(entry.mountName),
    readOnly: entry.readOnly,
    kind: entry.kind,
    ...(entry.branchId !== undefined ? { branchId: entry.branchId } : {}),
    ...(entry.slotId !== undefined ? { slotId: entry.slotId } : {}),
  };
}

const KIND_ORDER: Record<DesiredMountKind, number> = {
  user_share: 1,
  explore_slot: 2,
  merge_slot: 3,
  system_inbox: 4,
  system_tools: 5,
};

/**
 * Authoritative generation-monotonic VirtioFS desired mount table.
 */
export class DesiredMountTable {
  private readonly homeDir: string;
  private readonly now: () => number;
  private readonly protectedRoots = new Set<string>();
  /** Lowercased mountName -> DesiredMountEntry. */
  private readonly entriesByLowerName = new Map<string, DesiredMountEntry>();
  /** Lowercased retired opaque mount names (NEVER reused after unregistration). */
  private readonly retiredMountNames = new Set<string>();
  private mountGeneration: number;
  private grantGeneration: number;
  private lastAckedGeneration = 0;
  private updatedAt: number;

  constructor(opts: DesiredMountTableOptions = {}) {
    this.homeDir = opts.homeDir ?? os.homedir();
    this.now = opts.now ?? (() => Date.now());
    this.mountGeneration = Math.max(0, Math.floor(opts.initialMountGeneration ?? 0));
    this.grantGeneration = Math.max(0, Math.floor(opts.initialGrantGeneration ?? 0));
    this.updatedAt = this.now();

    const homeReal = resolveRealIfPossible(this.homeDir);
    for (const rel of DEFAULT_PROTECTED_HOME_REL_ROOTS) {
      this.protectedRoots.add(path.resolve(homeReal, rel));
    }
    if (opts.protectedRoots) {
      for (const root of opts.protectedRoots) {
        if (typeof root === 'string' && root.trim().length > 0) {
          this.addProtectedRoot(root);
        }
      }
    }

    if (opts.systemToolsPath) {
      this.setSystemTools(opts.systemToolsPath);
    }
    if (opts.systemInboxPath) {
      this.setSystemInbox(opts.systemInboxPath);
    }
  }

  /**
   * Registers a workspace / exploration-slot / merge-staging root directory that MUST NEVER
   * be exposed via `user_share` (neither itself, its descendants, nor any ancestor).
   */
  addProtectedRoot(dirPath: string): void {
    const resolved = path.resolve(dirPath);
    this.protectedRoots.add(resolved);
    const real = resolveRealIfPossible(resolved);
    this.protectedRoots.add(real);
  }

  getProtectedRoots(): string[] {
    return [...this.protectedRoots];
  }

  getMountGeneration(): number {
    return this.mountGeneration;
  }

  getGrantGeneration(): number {
    return this.grantGeneration;
  }

  getLastAckedGeneration(): number {
    return this.lastAckedGeneration;
  }

  isSynced(): boolean {
    return this.lastAckedGeneration >= this.mountGeneration;
  }

  /**
   * Monotonically advances `grantGeneration` (rejecting any stale/decreasing generation).
   */
  bumpGrantGeneration(nextGeneration?: number): number {
    if (nextGeneration !== undefined) {
      if (!Number.isSafeInteger(nextGeneration) || nextGeneration <= 0) {
        throw new MountTableError(
          'INVALID_GENERATION',
          `grantGeneration must be a positive safe integer; got ${String(nextGeneration)}`,
        );
      }
      if (nextGeneration < this.grantGeneration) {
        throw new MountTableError(
          'STALE_GENERATION',
          `Refusing stale grantGeneration ${nextGeneration} < current ${this.grantGeneration}`,
        );
      }
      this.grantGeneration = nextGeneration;
    } else {
      this.grantGeneration += 1;
    }
    this.updatedAt = this.now();
    return this.grantGeneration;
  }

  /**
   * Out-of-order dispatch guard (Codex §1 P0):
   * Returns `false` for any invalid generation, any generation already acknowledged
   * (`<= lastAckedGeneration`), or any generation superseded by a newer desired table
   * (`< mountGeneration`). Guarantees older updates NEVER overwrite newer state.
   */
  shouldApplyGeneration(generation: number): boolean {
    if (!Number.isSafeInteger(generation) || generation <= 0) {
      return false;
    }
    if (generation <= this.lastAckedGeneration) {
      return false;
    }
    if (generation < this.mountGeneration) {
      return false;
    }
    return true;
  }

  /**
   * Records a remote VM acknowledgement for `generation`.
   * Strictly rejects any generation `<= lastAckedGeneration` (stale/duplicate) or `> mountGeneration`
   * (when the table has active desired generations).
   */
  applyRemoteAck(generation: number): RemoteAckResult {
    if (!Number.isSafeInteger(generation) || generation <= 0) {
      return {
        accepted: false,
        stale: true,
        generation,
        lastAckedGeneration: this.lastAckedGeneration,
        mountGeneration: this.mountGeneration,
        synced: this.isSynced(),
        reason: `Invalid remote ack generation: ${String(generation)}`,
      };
    }
    if (generation <= this.lastAckedGeneration) {
      return {
        accepted: false,
        stale: true,
        generation,
        lastAckedGeneration: this.lastAckedGeneration,
        mountGeneration: this.mountGeneration,
        synced: this.isSynced(),
        reason: `Rejected stale ack generation ${generation} <= confirmed ${this.lastAckedGeneration}`,
      };
    }
    if (this.mountGeneration > 0 && generation > this.mountGeneration) {
      return {
        accepted: false,
        stale: false,
        generation,
        lastAckedGeneration: this.lastAckedGeneration,
        mountGeneration: this.mountGeneration,
        synced: this.isSynced(),
        reason: `Rejected unknown future ack generation ${generation} > desired ${this.mountGeneration}`,
      };
    }
    this.lastAckedGeneration = generation;
    return {
      accepted: true,
      stale: false,
      generation,
      lastAckedGeneration: this.lastAckedGeneration,
      mountGeneration: this.mountGeneration,
      synced: this.isSynced(),
    };
  }

  isMountNameRetired(mountName: string): boolean {
    return this.retiredMountNames.has(mountName.trim().toLowerCase());
  }

  getRetiredMountNames(): string[] {
    return [...this.retiredMountNames].sort();
  }

  /** Rehydrates persisted retired opaque mount names so retired IDs are never reused across restarts. */
  restoreRetiredMountNames(names: Iterable<string>): void {
    for (const raw of names) {
      if (typeof raw !== 'string') continue;
      const lower = raw.trim().toLowerCase();
      if (lower) {
        this.retiredMountNames.add(lower);
      }
    }
  }

  /** Allocates a fresh, opaque short ASCII slot mount name never active and never retired. */
  allocateSlotMountName(kind: 'explore_slot' | 'merge_slot'): string {
    const prefix = kind === 'explore_slot' ? SLOT_MOUNT_PREFIX : MERGE_SLOT_MOUNT_PREFIX;
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const shortId = crypto.randomBytes(4).toString('hex');
      const candidate = `${prefix}${shortId}`;
      const lower = candidate.toLowerCase();
      if (!this.entriesByLowerName.has(lower) && !this.retiredMountNames.has(lower)) {
        return candidate;
      }
    }
    throw new MountTableError('INVALID_MOUNT_NAME', `Unable to allocate unique ${kind} mount name`);
  }

  /** Sets or clears the read-only `BatonPass Tools` system mount entry. */
  setSystemTools(hostPath: string | null): DesiredMountTableSnapshot {
    const key = SYSTEM_TOOLS_MOUNT_NAME.toLowerCase();
    if (hostPath === null) {
      if (this.entriesByLowerName.delete(key)) {
        this.bumpMountGeneration();
      }
      return this.snapshot();
    }
    const canonical = resolveStrictNoSymlinkDir(hostPath);
    const others = this.listEntriesExcluding((e) => e.mountName.toLowerCase() === key);
    this.assertNoPathOverlapWithEntries(canonical, others, SYSTEM_TOOLS_MOUNT_NAME);

    this.entriesByLowerName.set(key, {
      mountName: SYSTEM_TOOLS_MOUNT_NAME,
      hostPath: canonical,
      readOnly: true,
      kind: 'system_tools',
    });
    this.bumpMountGeneration();
    return this.snapshot();
  }

  /** Sets or clears the `BatonPass Inbox` system mount entry. */
  setSystemInbox(hostPath: string | null, readOnly = false): DesiredMountTableSnapshot {
    const key = SYSTEM_INBOX_MOUNT_NAME.toLowerCase();
    if (hostPath === null) {
      if (this.entriesByLowerName.delete(key)) {
        this.bumpMountGeneration();
      }
      return this.snapshot();
    }
    const canonical = resolveStrictNoSymlinkDir(hostPath);
    const others = this.listEntriesExcluding((e) => e.mountName.toLowerCase() === key);
    this.assertNoPathOverlapWithEntries(canonical, others, SYSTEM_INBOX_MOUNT_NAME);

    this.entriesByLowerName.set(key, {
      mountName: SYSTEM_INBOX_MOUNT_NAME,
      hostPath: canonical,
      readOnly: Boolean(readOnly),
      kind: 'system_inbox',
    });
    this.bumpMountGeneration();
    return this.snapshot();
  }

  /**
   * Atomically replaces ONLY `user_share` entries without disturbing `system_tools`,
   * `system_inbox`, `explore_slot`, or `merge_slot` entries.
   * All incoming shares are validated BEFORE mutating table state (all-or-nothing).
   */
  syncUserShares(
    shares: readonly UserShareMountInput[],
    opts?: { grantGeneration?: number; bumpGrantGeneration?: boolean },
  ): DesiredMountTableSnapshot {
    const targetGrantGen = this.computeNextGrantGeneration(opts);
    const nonUserEntries = this.listEntriesExcluding((e) => e.kind === 'user_share');
    const reservedNonUserNames = new Set(nonUserEntries.map((e) => e.mountName.toLowerCase()));

    const validatedEntries: DesiredMountEntry[] = [];
    const seenNames = new Set<string>();

    for (const share of shares) {
      const entry = this.validateUserShareInput(
        share,
        targetGrantGen,
        reservedNonUserNames,
        seenNames,
        [...nonUserEntries, ...validatedEntries],
      );
      seenNames.add(entry.mountName.toLowerCase());
      validatedEntries.push(entry);
    }

    // Commit atomically: remove old user_share entries, insert validated replacements
    for (const [key, existing] of [...this.entriesByLowerName.entries()]) {
      if (existing.kind === 'user_share') {
        this.entriesByLowerName.delete(key);
      }
    }
    for (const entry of validatedEntries) {
      this.entriesByLowerName.set(entry.mountName.toLowerCase(), entry);
    }

    this.grantGeneration = targetGrantGen;
    this.bumpMountGeneration();
    return this.snapshot();
  }

  /** Adds or updates a single `user_share` entry without disturbing any system mount or active slot. */
  upsertUserShare(
    share: UserShareMountInput,
    opts?: { grantGeneration?: number; bumpGrantGeneration?: boolean },
  ): DesiredMountTableSnapshot {
    const targetGrantGen = this.computeNextGrantGeneration(opts);
    const trimmedName = validateBaseMountNameChars(share.mountName);
    const lowerName = trimmedName.toLowerCase();

    const existing = this.entriesByLowerName.get(lowerName);
    if (existing && existing.kind !== 'user_share') {
      throw new MountTableError(
        'RESERVED_MOUNT_NAME',
        `Cannot overwrite ${existing.kind} mount "${existing.mountName}" with a user_share`,
      );
    }

    const otherEntries = this.listEntriesExcluding(
      (e) =>
        e.kind === 'user_share' &&
        (e.mountName.toLowerCase() === lowerName ||
          (share.grantId !== undefined && e.grantId === share.grantId)),
    );
    const otherNames = new Set(otherEntries.map((e) => e.mountName.toLowerCase()));
    const validated = this.validateUserShareInput(
      share,
      targetGrantGen,
      otherNames,
      new Set(),
      otherEntries,
    );

    // Remove previous entry by grantId or mountName if renamed
    for (const [key, item] of [...this.entriesByLowerName.entries()]) {
      if (
        item.kind === 'user_share' &&
        (key === lowerName || (share.grantId !== undefined && item.grantId === share.grantId))
      ) {
        this.entriesByLowerName.delete(key);
      }
    }
    this.entriesByLowerName.set(validated.mountName.toLowerCase(), validated);

    this.grantGeneration = targetGrantGen;
    this.bumpMountGeneration();
    return this.snapshot();
  }

  /** Removes a `user_share` entry by `mountName` or `grantId` without touching system/slot mounts. */
  removeUserShare(
    mountNameOrGrantId: string,
    opts?: { grantGeneration?: number; bumpGrantGeneration?: boolean },
  ): DesiredMountTableSnapshot {
    const targetGrantGen = this.computeNextGrantGeneration(opts);
    const lower = mountNameOrGrantId.trim().toLowerCase();
    let removed = false;
    for (const [key, entry] of [...this.entriesByLowerName.entries()]) {
      if (entry.kind !== 'user_share') continue;
      if (key === lower || (entry.grantId && entry.grantId.toLowerCase() === lower)) {
        this.entriesByLowerName.delete(key);
        removed = true;
      }
    }
    this.grantGeneration = targetGrantGen;
    if (removed) {
      this.bumpMountGeneration();
    } else {
      this.updatedAt = this.now();
    }
    return this.snapshot();
  }

  /**
   * Registers an isolated exploration slot (`explore_slot`, `bp-slot-<shortId>`) into the unified
   * desired mount table without disturbing any `user_share`, system mount, or other slot.
   */
  registerExploreSlot(input: RegisterSlotMountInput): {
    entry: DesiredMountEntry;
    publicView: DesiredMountPublicEntry;
    snapshot: DesiredMountTableSnapshot;
  } {
    return this.registerSlotInternal('explore_slot', input);
  }

  /**
   * Registers an isolated semantic merge staging slot (`merge_slot`, `bp-merge-<shortId>`) into
   * the unified desired mount table without disturbing any `user_share`, system mount, or other slot.
   */
  registerMergeSlot(input: RegisterSlotMountInput): {
    entry: DesiredMountEntry;
    publicView: DesiredMountPublicEntry;
    snapshot: DesiredMountTableSnapshot;
  } {
    return this.registerSlotInternal('merge_slot', input);
  }

  /**
   * Unregisters an `explore_slot` or `merge_slot` by `slotId` or `mountName`, permanently
   * recording its `mountName` into `retiredMountNames` so it can NEVER be reused.
   */
  unregisterSlot(slotIdOrMountName: string): {
    removed: DesiredMountEntry | null;
    snapshot: DesiredMountTableSnapshot;
  } {
    const needle = slotIdOrMountName.trim();
    const needleLower = needle.toLowerCase();
    let matchedKey: string | null = null;
    let matchedEntry: DesiredMountEntry | null = null;

    for (const [key, entry] of this.entriesByLowerName.entries()) {
      if (entry.kind !== 'explore_slot' && entry.kind !== 'merge_slot') continue;
      if (key === needleLower || entry.slotId === needle) {
        matchedKey = key;
        matchedEntry = entry;
        break;
      }
    }

    if (!matchedKey || !matchedEntry) {
      return { removed: null, snapshot: this.snapshot() };
    }

    this.entriesByLowerName.delete(matchedKey);
    this.retiredMountNames.add(matchedKey);
    this.bumpMountGeneration();
    return {
      removed: cloneEntry(matchedEntry),
      snapshot: this.snapshot(),
    };
  }

  /**
   * Immediately unmounts and permanently retires every `explore_slot` / `merge_slot` derived
   * from `grantId`, advancing `grantGeneration` monotonically.
   */
  revokeSlotsByGrant(
    grantId: string,
    nextGrantGeneration?: number,
  ): {
    removed: DesiredMountEntry[];
    snapshot: DesiredMountTableSnapshot;
  } {
    const targetGrantGen = this.computeNextGrantGeneration(
      nextGrantGeneration !== undefined
        ? { grantGeneration: nextGrantGeneration }
        : { bumpGrantGeneration: true },
    );
    const removed: DesiredMountEntry[] = [];

    for (const [key, entry] of [...this.entriesByLowerName.entries()]) {
      if (
        (entry.kind === 'explore_slot' || entry.kind === 'merge_slot') &&
        entry.grantId === grantId
      ) {
        this.entriesByLowerName.delete(key);
        this.retiredMountNames.add(key);
        removed.push(cloneEntry(entry));
      }
    }

    this.grantGeneration = targetGrantGen;
    if (removed.length > 0) {
      this.bumpMountGeneration();
    } else {
      this.updatedAt = this.now();
    }
    return { removed, snapshot: this.snapshot() };
  }

  getEntryByMountName(mountName: string): DesiredMountEntry | null {
    const found = this.entriesByLowerName.get(mountName.trim().toLowerCase());
    return found ? cloneEntry(found) : null;
  }

  getEntryBySlotId(slotId: string): DesiredMountEntry | null {
    for (const entry of this.entriesByLowerName.values()) {
      if (entry.slotId === slotId) {
        return cloneEntry(entry);
      }
    }
    return null;
  }

  getPublicEntryBySlotId(slotId: string): DesiredMountPublicEntry | null {
    for (const entry of this.entriesByLowerName.values()) {
      if (entry.slotId === slotId) {
        return toPublicEntry(entry);
      }
    }
    return null;
  }

  /** Resolves the effective Guest path strictly from the live desired mount table (Codex §1). */
  resolveGuestPathForSlot(slotId: string): string | null {
    for (const entry of this.entriesByLowerName.values()) {
      if (entry.slotId === slotId) {
        return buildGuestMountPath(entry.mountName);
      }
    }
    return null;
  }

  snapshot(): DesiredMountTableSnapshot {
    return {
      mountGeneration: this.mountGeneration,
      grantGeneration: this.grantGeneration,
      entries: this.orderedEntries().map(cloneEntry),
      updatedAt: this.updatedAt,
    };
  }

  /**
   * Produces the complete `ActiveVmFolderShare[]` array for `batonpass-vmhost` `vm.set_folders`.
   * Excludes `system_tools` (`BatonPass Tools`) by default because `batonpass-vmhost` always
   * injects read-only `BatonPass Tools` itself and rejects it in `vm.set_folders`.
   */
  toVmHostShares(opts?: { includeSystemTools?: boolean }): ActiveVmFolderShare[] {
    const includeSystemTools = opts?.includeSystemTools === true;
    const out: ActiveVmFolderShare[] = [];
    for (const entry of this.orderedEntries()) {
      if (entry.kind === 'system_tools' && !includeSystemTools) {
        continue;
      }
      out.push({
        mountName: entry.mountName,
        hostPath: entry.hostPath,
        readOnly: entry.readOnly,
      });
    }
    return out;
  }

  /**
   * Produces strictly sanitized public mount views (ZERO `hostPath`, strictly `guestPath`).
   */
  toPublicViews(): DesiredMountPublicEntry[] {
    return this.orderedEntries().map(toPublicEntry);
  }

  private bumpMountGeneration(): void {
    this.mountGeneration += 1;
    this.updatedAt = this.now();
  }

  private computeNextGrantGeneration(opts?: {
    grantGeneration?: number;
    bumpGrantGeneration?: boolean;
  }): number {
    if (opts?.grantGeneration !== undefined) {
      if (!Number.isSafeInteger(opts.grantGeneration) || opts.grantGeneration <= 0) {
        throw new MountTableError(
          'INVALID_GENERATION',
          `grantGeneration must be a positive safe integer; got ${String(opts.grantGeneration)}`,
        );
      }
      if (opts.grantGeneration < this.grantGeneration) {
        throw new MountTableError(
          'STALE_GENERATION',
          `Refusing stale grantGeneration ${opts.grantGeneration} < current ${this.grantGeneration}`,
        );
      }
      return opts.grantGeneration;
    }
    return opts?.bumpGrantGeneration === false ? this.grantGeneration : this.grantGeneration + 1;
  }

  private orderedEntries(): DesiredMountEntry[] {
    return [...this.entriesByLowerName.values()].sort((a, b) => {
      const ka = KIND_ORDER[a.kind];
      const kb = KIND_ORDER[b.kind];
      if (ka !== kb) return ka - kb;
      return a.mountName.localeCompare(b.mountName);
    });
  }

  private listEntriesExcluding(predicate: (entry: DesiredMountEntry) => boolean): DesiredMountEntry[] {
    const out: DesiredMountEntry[] = [];
    for (const entry of this.entriesByLowerName.values()) {
      if (!predicate(entry)) out.push(entry);
    }
    return out;
  }

  private assertNoPathOverlapWithEntries(
    canonicalPath: string,
    existingEntries: readonly DesiredMountEntry[],
    mountName: string,
  ): void {
    for (const other of existingEntries) {
      if (isEqualPath(canonicalPath, other.hostPath)) {
        throw new MountTableError(
          'PATH_OVERLAP',
          `Mount "${mountName}" duplicates host directory already mounted as "${other.mountName}"`,
          { mountName, conflictingMountName: other.mountName },
        );
      }
      if (
        isStrictAncestor(canonicalPath, other.hostPath) ||
        isStrictAncestor(other.hostPath, canonicalPath)
      ) {
        throw new MountTableError(
          'PATH_OVERLAP',
          `Mount "${mountName}" has parent/child directory overlap with "${other.mountName}"`,
          { mountName, conflictingMountName: other.mountName },
        );
      }
    }
  }

  private validateUserShareInput(
    share: UserShareMountInput,
    grantGeneration: number,
    existingNamesLower: ReadonlySet<string>,
    batchSeenNamesLower: ReadonlySet<string>,
    existingEntries: readonly DesiredMountEntry[],
  ): DesiredMountEntry {
    const mountName = validateBaseMountNameChars(share.mountName);
    const lower = mountName.toLowerCase();

    if (isSystemOrSlotReservedMountName(mountName)) {
      throw new MountTableError(
        'RESERVED_MOUNT_NAME',
        `User share mountName "${mountName}" collides with a reserved system name (${RESERVED_SYSTEM_MOUNT_NAMES.join(', ')}) or slot prefix (${SLOT_MOUNT_PREFIX} / ${MERGE_SLOT_MOUNT_PREFIX})`,
      );
    }
    if (this.retiredMountNames.has(lower)) {
      throw new MountTableError(
        'RETIRED_MOUNT_NAME',
        `Mount name "${mountName}" was previously retired and cannot be reused`,
      );
    }
    if (existingNamesLower.has(lower) || batchSeenNamesLower.has(lower)) {
      throw new MountTableError(
        'DUPLICATE_MOUNT_NAME',
        `Duplicate mountName "${mountName}" in desired mount table`,
      );
    }

    const canonical = resolveStrictNoSymlinkDir(share.hostPath);

    // Enforce full folder-sandbox security redlines on user shares
    const check = validateHostFolderForGrant(canonical, { homeDir: this.homeDir });
    if (!check.ok) {
      throw new MountTableError('FORBIDDEN_HOST_PATH', check.reason, {
        validationCode: check.code,
      });
    }

    // Refuse exposing any protected workspace/staging/slot root, descendant, OR ancestor as user_share!
    for (const protRoot of this.protectedRoots) {
      const protTargets = [protRoot, resolveRealIfPossible(protRoot)];
      for (const target of protTargets) {
        if (isSameOrDescendant(canonical, target) || isStrictAncestor(canonical, target)) {
          throw new MountTableError(
            'PROTECTED_ROOT_OVERLAP',
            `Refusing user_share "${mountName}" overlapping protected BatonPass workspace/staging root`,
            { mountName },
          );
        }
      }
    }

    this.assertNoPathOverlapWithEntries(canonical, existingEntries, mountName);

    return {
      mountName,
      hostPath: check.canonicalPath,
      readOnly: Boolean(share.readOnly),
      kind: 'user_share',
      ...(share.grantId ? { grantId: share.grantId } : {}),
      grantGeneration,
    };
  }

  private validateSlotHostDir(
    rawHostPath: string,
    kind: 'explore_slot' | 'merge_slot',
    mountName: string,
  ): string {
    const canonical = resolveStrictNoSymlinkDir(rawHostPath);
    const homeReal = resolveRealIfPossible(this.homeDir);

    // Reject Library/Caches for exploration & merge slots (Codex §1)
    if (isLibraryCachesPath(canonical, homeReal)) {
      throw new MountTableError(
        'UNSAFE_STORAGE_PATH',
        `Refusing ${kind} "${mountName}" inside Library/Caches`,
      );
    }

    // Reject roots (`/` / `/Volumes` / `$HOME` / `/Users`)
    if (
      isEqualPath(canonical, '/') ||
      isEqualPath(canonical, '/Volumes') ||
      isEqualPath(canonical, homeReal) ||
      isEqualPath(canonical, '/Users')
    ) {
      throw new MountTableError(
        'FORBIDDEN_HOST_PATH',
        `Refusing forbidden root directory for ${kind} "${mountName}"`,
      );
    }

    // Reject other users' home directories under /Users/*
    const underHome = isSameOrDescendant(canonical, homeReal);
    if (!underHome && isSameOrDescendant(canonical, '/Users')) {
      throw new MountTableError(
        'FORBIDDEN_HOST_PATH',
        `Refusing another user's directory for ${kind} "${mountName}"`,
      );
    }

    // Reject system directories
    if (!underHome) {
      for (const sysRoot of BLOCKED_SLOT_SYSTEM_TREES) {
        const sysReal = resolveRealIfPossible(sysRoot);
        if (isSameOrDescendant(canonical, sysRoot) || isSameOrDescendant(canonical, sysReal)) {
          throw new MountTableError(
            'FORBIDDEN_HOST_PATH',
            `Refusing system directory "${sysRoot}" for ${kind} "${mountName}"`,
          );
        }
      }
    }

    // Reject sensitive credential trees (exact, descendant, OR ancestor)
    for (const rel of SENSITIVE_SLOT_HOME_REL_PATHS) {
      const absSensitive = path.join(homeReal, rel);
      const sensitiveReal = resolveRealIfPossible(absSensitive);
      for (const target of [absSensitive, sensitiveReal]) {
        if (isSameOrDescendant(canonical, target) || isStrictAncestor(canonical, target)) {
          throw new MountTableError(
            'FORBIDDEN_HOST_PATH',
            `Refusing sensitive directory "~/${rel}" for ${kind} "${mountName}"`,
          );
        }
      }
    }

    // Reject mounting a protected root itself or an ancestor of a protected root (slots MUST be leaf dirs!)
    for (const protRoot of this.protectedRoots) {
      const protTargets = [protRoot, resolveRealIfPossible(protRoot)];
      for (const target of protTargets) {
        if (isEqualPath(canonical, target) || isStrictAncestor(canonical, target)) {
          throw new MountTableError(
            'PROTECTED_ROOT_OVERLAP',
            `Refusing ${kind} "${mountName}" exposing protected workspace/staging root or ancestor`,
          );
        }
      }
    }

    return canonical;
  }

  private registerSlotInternal(
    kind: 'explore_slot' | 'merge_slot',
    input: RegisterSlotMountInput,
  ): {
    entry: DesiredMountEntry;
    publicView: DesiredMountPublicEntry;
    snapshot: DesiredMountTableSnapshot;
  } {
    if (typeof input.slotId !== 'string' || !SAFE_SLOT_ID_RE.test(input.slotId)) {
      throw new MountTableError(
        'INVALID_SLOT_ID',
        `Invalid slotId "${String(input.slotId)}"; expected safe ASCII identifier`,
      );
    }

    for (const existing of this.entriesByLowerName.values()) {
      if (existing.slotId === input.slotId) {
        throw new MountTableError(
          'DUPLICATE_SLOT_ID',
          `Slot "${input.slotId}" is already registered as "${existing.mountName}"`,
        );
      }
    }

    const mountName = input.mountName
      ? validateBaseMountNameChars(input.mountName)
      : this.allocateSlotMountName(kind);

    if (!isValidOpaqueSlotMountName(mountName, kind)) {
      const expectedPrefix = kind === 'explore_slot' ? SLOT_MOUNT_PREFIX : MERGE_SLOT_MOUNT_PREFIX;
      throw new MountTableError(
        'INVALID_MOUNT_NAME',
        `${kind} mountName "${mountName}" must be an opaque lowercase ASCII ID starting with "${expectedPrefix}"`,
      );
    }

    const lower = mountName.toLowerCase();
    if (this.retiredMountNames.has(lower)) {
      throw new MountTableError(
        'RETIRED_MOUNT_NAME',
        `Slot mountName "${mountName}" was retired and can NEVER be reused`,
      );
    }
    if (this.entriesByLowerName.has(lower)) {
      throw new MountTableError(
        'DUPLICATE_MOUNT_NAME',
        `Slot mountName "${mountName}" is already active in desired mount table`,
      );
    }

    if (
      input.grantGeneration !== undefined &&
      input.grantGeneration < this.grantGeneration
    ) {
      throw new MountTableError(
        'STALE_GENERATION',
        `Refusing ${kind} "${mountName}" authorized at stale grantGeneration ${input.grantGeneration} < current ${this.grantGeneration}`,
      );
    }

    const canonical = this.validateSlotHostDir(input.hostPath, kind, mountName);
    this.assertNoPathOverlapWithEntries(canonical, [...this.entriesByLowerName.values()], mountName);

    const entry: DesiredMountEntry = {
      mountName,
      hostPath: canonical,
      readOnly: Boolean(input.readOnly ?? false),
      kind,
      slotId: input.slotId,
      ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
      ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
      ...(input.grantGeneration !== undefined ? { grantGeneration: input.grantGeneration } : {}),
    };

    this.entriesByLowerName.set(lower, entry);
    this.bumpMountGeneration();

    return {
      entry: cloneEntry(entry),
      publicView: toPublicEntry(entry),
      snapshot: this.snapshot(),
    };
  }
}
