/**
 * Unified Serialized Workspace Transaction Coordinator (P0-2 + §1.5 split from `VmManager`).
 *
 * Security & consistency invariants:
 * - Single serialized transaction queue covering ALL snapshot, checkpoint capture, single-folder
 *   restore, multi-folder timeline rewind, and human recovery acknowledgment operations.
 * - Zero Electron or Virtualization.framework dependencies — 100% unit-testable headless.
 * - Persistent `0o600` non-symlink atomic write-ahead journal (`restore-journal.json`, `fsync` + `rename`)
 *   recording `txId`, `kind`, target eligibility (`grant.enabled && grant.mode === 'rw'`), pre-pinned
 *   `undoSnapshotIds`, per-target progress, and terminal state (`committed | rolled_back | skipped_only | recovery_required`).
 * - Multi-folder partial failure automatically rolls back already-restored folders in reverse order
 *   using their pre-pinned `undoSnapshotIds`.
 * - If reverse compensation fails — OR if startup detects an unfinished journal (`preparing`,
 *   `in_progress`, `compensating`, or `recovery_required`) — enters persistent `recovery_required`
 *   state, refusing further restores and keeping writes locked until explicit `acknowledgeRecovery(...)`.
 * - If ALL targets are skipped (missing / disabled / read-only), NEVER falsely reports file restore success.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FolderDiffSummary,
  FolderSnapshotMeta,
  SharedFolderGrant,
} from '@batonpass/protocol';
import {
  ApfsFolderTimeMachine,
  RestoreError,
  type RestoreSnapshotResult,
} from './apfs-clone.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';

export const DEFAULT_RESTORE_JOURNAL_PATH = path.join(
  DEFAULT_USER_STATE_DIR,
  'restore-journal.json',
);

const MAX_JOURNAL_BYTES = 256 * 1024;

export type WorkspaceRestoreKind = 'single_folder' | 'timeline_rewind';

export type WorkspaceRestoreJournalStatus =
  | 'preparing'
  | 'in_progress'
  | 'compensating'
  | 'committed'
  | 'rolled_back'
  | 'recovered'
  | 'skipped_only'
  | 'recovery_required';

export type WorkspaceRestoreTargetStatus =
  | 'pending'
  | 'skipped'
  | 'restored'
  | 'compensated'
  | 'failed'
  | 'compensation_failed';

export type WorkspaceRestoreSkipReason =
  | 'grant_missing'
  | 'grant_disabled'
  | 'grant_read_only'
  | 'snapshot_missing';

export interface WorkspaceRestoreTargetRecord {
  grantId: string;
  mountName: string;
  snapshotId: string;
  /** Host path resolved locally during prepare (persisted ONLY in host `0o600` journal, NEVER exposed via MCP). */
  hostPath?: string;
  status: WorkspaceRestoreTargetStatus;
  skipReason?: WorkspaceRestoreSkipReason;
  undoSnapshotId?: string;
  errorCode?: string;
  errorMessage?: string;
  verified?: boolean;
  updatedAt: number;
}

export type WorkspaceRecoveryResolution = 'reviewed' | 'reconciled' | 'abandoned';

export interface WorkspaceRestoreJournal {
  version: 1;
  txId: string;
  kind: WorkspaceRestoreKind;
  checkpointId?: string;
  status: WorkspaceRestoreJournalStatus;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  targets: WorkspaceRestoreTargetRecord[];
  errorCode?: string;
  errorMessage?: string;
  recoveryReason?: string;
  recoveryAcknowledgedAt?: number;
  recoveryAcknowledgedBy?: string;
  recoveryResolution?: WorkspaceRecoveryResolution;
}

export interface WorkspaceRestoreTargetInput {
  grantId: string;
  snapshotId: string;
  mountName?: string;
}

export interface WorkspaceRestoreRequest {
  kind: WorkspaceRestoreKind;
  checkpointId?: string;
  targets: readonly WorkspaceRestoreTargetInput[];
  /**
   * Policy when a target grant is missing, disabled, read-only, or missing the requested snapshot:
   * - `'fail_closed'` (default for `single_folder`): abort immediately on the first ineligible target without touching disk.
   * - `'fail_all'` (Codex P0-1 strict multi-folder rewind): preflight ALL targets first, report every
   *   ineligible target in `skippedTargets`, and abort without touching disk if ANY target is ineligible.
   * - `'skip_ineligible'` (default for `timeline_rewind`): explicitly mark ineligible targets `skipped`;
   *   if ZERO eligible targets remain, return `ok: false, status: 'skipped_only'` (NEVER report success).
   */
  ineligiblePolicy?: 'fail_closed' | 'skip_ineligible' | 'fail_all';
  /** Optional quiescence gate invoked before mutating disk (e.g. verifying zero in-flight Guest writers). */
  assertWritersQuiescent?: () => Promise<void> | void;
  /** Optional hook forwarded to `ApfsFolderTimeMachine.restoreSnapshot` for each target (tests / diagnostics). */
  beforeMutateTargetHook?: (grantId: string, snapshotId: string) => Promise<void> | void;
  /** Optional hook invoked after disk writes finish and right before terminal `strict_hash` verification (tests). */
  afterMutateTargetBeforeVerifyHook?: (grantId: string, snapshotId: string) => Promise<void> | void;
}

export interface WorkspaceRestoredTargetInfo {
  grantId: string;
  mountName: string;
  snapshotId: string;
  undoSnapshotId: string;
  diff: FolderDiffSummary;
  verified: boolean;
}

export interface WorkspaceSkippedTargetInfo {
  grantId: string;
  mountName: string;
  snapshotId: string;
  reason: WorkspaceRestoreSkipReason;
}

export interface WorkspaceRestoreResult {
  ok: boolean;
  txId: string;
  kind: WorkspaceRestoreKind;
  status: 'committed' | 'rolled_back' | 'skipped_only' | 'recovery_required';
  restoredTargets: WorkspaceRestoredTargetInfo[];
  skippedTargets: WorkspaceSkippedTargetInfo[];
  compensatedGrantIds: string[];
  recoveryRequired: boolean;
  errorCode?: string;
  errorMessage?: string;
  journal: WorkspaceRestoreJournal;
}

export interface MultiFolderSnapshotCaptureResult {
  snapshots: Array<{
    grant: SharedFolderGrant;
    snapshot: FolderSnapshotMeta;
  }>;
  skipped: Array<{
    grantId: string;
    reason: 'grant_missing' | 'grant_disabled' | 'grant_read_only';
  }>;
  errors: Array<{
    grantId: string;
    mountName: string;
    message: string;
  }>;
}

export interface WorkspaceCoordinatorOptions {
  timeMachine: ApfsFolderTimeMachine;
  /** Live lookup for current SharedFolderGrant authorization state (`enabled` + `mode`). */
  resolveGrant: (grantId: string) => SharedFolderGrant | null | undefined;
  /** Optional provider of protected snapshot IDs per grant (e.g. active timeline checkpoints). */
  getProtectedSnapshotIds?: (grantId: string, extraIds?: readonly string[]) => string[];
  /** Path to persistent `0o600` write-ahead transaction journal (injectable for headless unit tests). */
  journalPath?: string;
  /** Optional listener notified whenever persistent `recoveryRequired` state changes. */
  onRecoveryStateChanged?: (
    recoveryRequired: boolean,
    journal: WorkspaceRestoreJournal | null,
  ) => void;
  /** Optional hook invoked immediately after a target is restored (tests / instrumentation). */
  onAfterTargetRestore?: (grantId: string, snapshotId: string) => Promise<void> | void;
  /** Optional hook invoked immediately before reverse-compensating a target (tests / fault injection). */
  onBeforeCompensateTarget?: (grantId: string, undoSnapshotId: string) => Promise<void> | void;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
}

const UNFINISHED_JOURNAL_STATUSES = new Set<WorkspaceRestoreJournalStatus>([
  'preparing',
  'in_progress',
  'compensating',
  'recovery_required',
]);

function cloneJournal(j: WorkspaceRestoreJournal): WorkspaceRestoreJournal {
  return {
    ...j,
    targets: j.targets.map((t) => ({ ...t })),
  };
}

function writeJournalAtomic0600(journalPath: string, journal: WorkspaceRestoreJournal): void {
  const resolvedPath = path.resolve(journalPath);
  const parentDir = ensurePrivateUserDir(path.dirname(resolvedPath));

  // Refuse symlink target at journalPath (fail-closed)
  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing unsafe restore journal target (symlink or non-file): ${resolvedPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const tmpPath = path.join(
    parentDir,
    `.restore-journal.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  const fd = fs.openSync(tmpPath, flags, 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
    if (typeof process.getuid === 'function') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, resolvedPath);
}

function readJournalStrict0600(journalPath: string): WorkspaceRestoreJournal | null {
  const resolvedPath = path.resolve(journalPath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing unsafe restore journal (symlink or non-file): ${resolvedPath}`);
  }
  if (typeof process.getuid === 'function' && (lst.mode & 0o077) !== 0) {
    throw new Error(
      `Restore journal has overly broad permissions (${(lst.mode & 0o777).toString(8)}): ${resolvedPath}`,
    );
  }

  const fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_JOURNAL_BYTES) {
      throw new Error(`Restore journal invalid or exceeds ${MAX_JOURNAL_BYTES} bytes`);
    }
    const raw = fs.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WorkspaceRestoreJournal>;
    if (
      parsed.version !== 1 ||
      typeof parsed.txId !== 'string' ||
      (parsed.kind !== 'single_folder' && parsed.kind !== 'timeline_rewind') ||
      typeof parsed.status !== 'string' ||
      !Array.isArray(parsed.targets)
    ) {
      throw new Error('Restore journal schema validation failed');
    }
    return parsed as WorkspaceRestoreJournal;
  } finally {
    fs.closeSync(fd);
  }
}

function extractErrorCode(err: unknown): string {
  if (err instanceof RestoreError) return err.code;
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return 'RESTORE_FAILED';
}

function skipReasonToErrorCode(reason: WorkspaceRestoreSkipReason): string {
  switch (reason) {
    case 'grant_missing':
      return 'GRANT_MISSING';
    case 'grant_disabled':
      return 'GRANT_DISABLED';
    case 'grant_read_only':
      return 'GRANT_READ_ONLY';
    case 'snapshot_missing':
      return 'SNAPSHOT_MISSING';
  }
}

function skipReasonToMessage(reason: WorkspaceRestoreSkipReason, label: string): string {
  switch (reason) {
    case 'grant_missing':
      return `共享目录授权不存在或已被移除：${label}`;
    case 'grant_disabled':
      return `共享目录授权已禁用，禁止执行恢复：${label}`;
    case 'grant_read_only':
      return `共享目录当前为只读模式 (RO)，禁止执行恢复：${label}`;
    case 'snapshot_missing':
      return `未找到目标 APFS 快照：${label}`;
  }
}

export class WorkspaceCoordinator {
  private readonly timeMachine: ApfsFolderTimeMachine;
  private readonly resolveGrant: (grantId: string) => SharedFolderGrant | null | undefined;
  private readonly getProtectedSnapshotIds: (grantId: string, extraIds?: readonly string[]) => string[];
  private readonly journalPath: string;
  private readonly onRecoveryStateChanged?: (
    recoveryRequired: boolean,
    journal: WorkspaceRestoreJournal | null,
  ) => void;
  private readonly onAfterTargetRestore?: (grantId: string, snapshotId: string) => Promise<void> | void;
  private readonly onBeforeCompensateTarget?: (
    grantId: string,
    undoSnapshotId: string,
  ) => Promise<void> | void;
  private readonly now: () => number;

  private queue: Promise<unknown> = Promise.resolve();
  private activeOps = 0;
  private recoveryRequired = false;
  private lastJournal: WorkspaceRestoreJournal | null = null;

  constructor(opts: WorkspaceCoordinatorOptions) {
    this.timeMachine = opts.timeMachine;
    this.resolveGrant = opts.resolveGrant;
    this.getProtectedSnapshotIds =
      opts.getProtectedSnapshotIds ?? ((_grantId, extraIds = []) => [...extraIds]);
    this.journalPath = path.resolve(opts.journalPath ?? DEFAULT_RESTORE_JOURNAL_PATH);
    this.onRecoveryStateChanged = opts.onRecoveryStateChanged;
    this.onAfterTargetRestore = opts.onAfterTargetRestore;
    this.onBeforeCompensateTarget = opts.onBeforeCompensateTarget;
    this.now = opts.now ?? (() => Date.now());

    this.loadJournalOnStartup();
  }

  /**
   * Loads any persisted `restore-journal.json` on startup.
   * Any unfinished transaction (`preparing`, `in_progress`, `compensating`, `recovery_required`)
   * OR corrupted/tampered journal immediately locks the coordinator into persistent `recovery_required`
   * until explicit human `acknowledgeRecovery(...)`.
   */
  loadJournalOnStartup(): { recoveryRequired: boolean; journal: WorkspaceRestoreJournal | null } {
    try {
      const loaded = readJournalStrict0600(this.journalPath);
      if (!loaded) {
        this.lastJournal = null;
        this.recoveryRequired = false;
        return { recoveryRequired: false, journal: null };
      }

      if (UNFINISHED_JOURNAL_STATUSES.has(loaded.status)) {
        const prevStatus = loaded.status;
        const ts = this.now();
        const lockedJournal: WorkspaceRestoreJournal = {
          ...cloneJournal(loaded),
          status: 'recovery_required',
          updatedAt: ts,
          recoveryReason:
            loaded.recoveryReason ??
            `Startup detected unfinished restore transaction "${loaded.txId}" (previous status: ${prevStatus})`,
        };
        try {
          writeJournalAtomic0600(this.journalPath, lockedJournal);
        } catch {
          // Even if re-persisting fails, remain strictly locked in memory
        }
        this.lastJournal = lockedJournal;
        this.recoveryRequired = true;
        this.onRecoveryStateChanged?.(true, cloneJournal(lockedJournal));
        return { recoveryRequired: true, journal: cloneJournal(lockedJournal) };
      }

      this.lastJournal = cloneJournal(loaded);
      this.recoveryRequired = false;
      return { recoveryRequired: false, journal: cloneJournal(loaded) };
    } catch (err) {
      // Corrupted / unreadable / tampered journal -> fail-closed into recovery_required
      const ts = this.now();
      const synthetic: WorkspaceRestoreJournal = {
        version: 1,
        txId: `corrupt_${ts}`,
        kind: 'timeline_rewind',
        status: 'recovery_required',
        startedAt: ts,
        updatedAt: ts,
        targets: [],
        errorCode: 'JOURNAL_CORRUPT',
        errorMessage: err instanceof Error ? err.message : String(err),
        recoveryReason: `Startup failed to verify restore journal: ${err instanceof Error ? err.message : String(err)}`,
      };
      this.lastJournal = synthetic;
      this.recoveryRequired = true;
      this.onRecoveryStateChanged?.(true, cloneJournal(synthetic));
      return { recoveryRequired: true, journal: cloneJournal(synthetic) };
    }
  }

  isRecoveryRequired(): boolean {
    return this.recoveryRequired;
  }

  isBusy(): boolean {
    return this.activeOps > 0;
  }

  getJournalPath(): string {
    return this.journalPath;
  }

  getLastJournal(): WorkspaceRestoreJournal | null {
    return this.lastJournal ? cloneJournal(this.lastJournal) : null;
  }

  /**
   * Runs an arbitrary workspace operation strictly serialized behind all active snapshots,
   * checkpoints, restores, and recovery acknowledgments.
   */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      this.activeOps += 1;
      try {
        return await fn();
      } finally {
        this.activeOps -= 1;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Serialized snapshot creation for a single enabled RW grant.
   */
  createSnapshot(
    grantId: string,
    label?: string,
    opts?: { protectedSnapshotIds?: string[] },
  ): Promise<FolderSnapshotMeta> {
    return this.runExclusive(async () => {
      if (this.recoveryRequired) {
        throw Object.assign(
          new Error('Workspace is in recovery_required state; acknowledge recovery before creating snapshots'),
          { code: 'RECOVERY_REQUIRED' },
        );
      }
      const grant = this.resolveGrant(grantId);
      if (!grant) {
        throw Object.assign(new Error(`Shared folder grant "${grantId}" not found`), {
          code: 'GRANT_MISSING',
        });
      }
      if (!grant.enabled) {
        throw Object.assign(
          new Error(`Shared folder grant "${grant.mountName}" is disabled`),
          { code: 'GRANT_DISABLED' },
        );
      }
      if (grant.mode !== 'rw') {
        throw Object.assign(
          new Error(`Shared folder grant "${grant.mountName}" is read-only (RO)`),
          { code: 'GRANT_READ_ONLY' },
        );
      }
      const protectedIds = this.getProtectedSnapshotIds(grant.id, opts?.protectedSnapshotIds);
      return await this.timeMachine.createSnapshot(grant, label, {
        protectedSnapshotIds: protectedIds,
      });
    });
  }

  /**
   * Serialized multi-folder snapshot capture (e.g. timeline checkpoints), verifying
   * `grant.enabled && grant.mode === 'rw'` for every grant and reporting skips/errors explicitly.
   */
  captureMultiFolderSnapshots(
    grantIds: readonly string[],
    label: string,
    opts?: { protectedSnapshotIdsByGrant?: ReadonlyMap<string, readonly string[]> },
  ): Promise<MultiFolderSnapshotCaptureResult> {
    return this.runExclusive(async () => {
      if (this.recoveryRequired) {
        throw Object.assign(
          new Error('Workspace is in recovery_required state; acknowledge recovery before capturing checkpoints'),
          { code: 'RECOVERY_REQUIRED' },
        );
      }
      const snapshots: MultiFolderSnapshotCaptureResult['snapshots'] = [];
      const skipped: MultiFolderSnapshotCaptureResult['skipped'] = [];
      const errors: MultiFolderSnapshotCaptureResult['errors'] = [];

      for (const grantId of grantIds) {
        const grant = this.resolveGrant(grantId);
        if (!grant) {
          skipped.push({ grantId, reason: 'grant_missing' });
          continue;
        }
        if (!grant.enabled) {
          skipped.push({ grantId, reason: 'grant_disabled' });
          continue;
        }
        if (grant.mode !== 'rw') {
          skipped.push({ grantId, reason: 'grant_read_only' });
          continue;
        }
        const extraProtected = opts?.protectedSnapshotIdsByGrant?.get(grant.id) ?? [];
        const protectedIds = this.getProtectedSnapshotIds(grant.id, extraProtected);
        try {
          const snapshot = await this.timeMachine.createSnapshot(grant, label, {
            protectedSnapshotIds: protectedIds,
          });
          snapshots.push({ grant, snapshot });
        } catch (err) {
          errors.push({
            grantId: grant.id,
            mountName: grant.mountName,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return { snapshots, skipped, errors };
    });
  }

  /**
   * Unified transactional restore entry point for BOTH Studio single-folder restore
   * (`kind: 'single_folder'`) and Timeline multi-folder rewind (`kind: 'timeline_rewind'`).
   */
  executeRestore(request: WorkspaceRestoreRequest): Promise<WorkspaceRestoreResult> {
    return this.runExclusive(() => this.executeRestoreInternal(request));
  }

  /**
   * Host-controlled entry point (Codex P0-1) that serializes behind active transactions, persists
   * `status: 'recovery_required'` to `0o600` `restore-journal.json`, locks `this.recoveryRequired = true`,
   * and fires `onRecoveryStateChanged(true, ...)`.
   *
   * Used by `VmManager` when a post-restore step (e.g. `timelineRewind` / `switchBranch` metadata
   * commit or Guest workspace refresh) fails after host disk mutations so restarts stay fail-closed
   * locked until explicit human `acknowledgeRecovery(...)`.
   * NEVER expose this method to MCP Agents.
   */
  markExternalRecoveryRequired(
    reason: string,
    journalPatch?: Partial<WorkspaceRestoreJournal>,
  ): Promise<WorkspaceRestoreJournal> {
    return this.runExclusive(async () => {
      const ts = this.now();
      const cleanReason =
        typeof reason === 'string' && reason.trim().length > 0
          ? reason.trim()
          : 'External workspace recovery required';
      const base = this.lastJournal ? cloneJournal(this.lastJournal) : null;
      const patchedTargets = Array.isArray(journalPatch?.targets)
        ? journalPatch.targets.map((t) => ({ ...t }))
        : (base?.targets ?? []);
      const resolvedKind: WorkspaceRestoreKind =
        journalPatch?.kind === 'single_folder' || journalPatch?.kind === 'timeline_rewind'
          ? journalPatch.kind
          : (base?.kind ?? 'timeline_rewind');
      const resolvedTxId =
        typeof journalPatch?.txId === 'string' && journalPatch.txId.trim().length > 0
          ? journalPatch.txId.trim()
          : (base?.txId ?? `ext_rec_${ts}_${crypto.randomBytes(4).toString('hex')}`);

      const lockedJournal: WorkspaceRestoreJournal = {
        version: 1,
        txId: resolvedTxId,
        kind: resolvedKind,
        ...(journalPatch?.checkpointId ?? base?.checkpointId
          ? { checkpointId: journalPatch?.checkpointId ?? base?.checkpointId }
          : {}),
        status: 'recovery_required',
        startedAt:
          typeof journalPatch?.startedAt === 'number' && Number.isFinite(journalPatch.startedAt)
            ? journalPatch.startedAt
            : (base?.startedAt ?? ts),
        updatedAt: ts,
        targets: patchedTargets,
        ...(journalPatch?.errorCode ?? base?.errorCode
          ? { errorCode: journalPatch?.errorCode ?? base?.errorCode }
          : {}),
        ...(journalPatch?.errorMessage ?? base?.errorMessage
          ? { errorMessage: journalPatch?.errorMessage ?? base?.errorMessage }
          : {}),
        recoveryReason: cleanReason,
      };

      // Fail-closed: always lock in memory even if persisting the journal throws (e.g. disk full / symlink)
      this.lastJournal = cloneJournal(lockedJournal);
      this.recoveryRequired = true;
      let persistErr: unknown;
      try {
        writeJournalAtomic0600(this.journalPath, lockedJournal);
      } catch (err) {
        persistErr = err;
      }
      this.onRecoveryStateChanged?.(true, cloneJournal(lockedJournal));
      if (persistErr) {
        throw persistErr;
      }
      return cloneJournal(lockedJournal);
    });
  }

  /**
   * Explicitly acknowledges and clears persistent `recovery_required` state after human review.
   * Persists the cleared journal to disk (`0o600` `fsync` + `rename`) BEFORE clearing in-memory
   * `this.recoveryRequired` so a persistence failure stays fail-closed locked.
   * NEVER expose this method to MCP Agents.
   */
  acknowledgeRecovery(opts?: {
    reason?: string;
    acknowledgedBy?: string;
    resolution?: WorkspaceRecoveryResolution;
  }): Promise<WorkspaceRestoreJournal | null> {
    return this.runExclusive(async () => {
      const ts = this.now();
      const resolution: WorkspaceRecoveryResolution = opts?.resolution ?? 'reviewed';
      let persistedJournal: WorkspaceRestoreJournal | null = null;
      if (this.lastJournal) {
        const cleared: WorkspaceRestoreJournal = {
          ...cloneJournal(this.lastJournal),
          status: 'recovered',
          updatedAt: ts,
          completedAt: this.lastJournal.completedAt ?? ts,
          recoveryAcknowledgedAt: ts,
          recoveryAcknowledgedBy: opts?.acknowledgedBy ?? 'human',
          recoveryResolution: resolution,
          ...(opts?.reason ? { recoveryReason: opts.reason } : {}),
        };
        // Persist FIRST before clearing in-memory lock (fail-closed on I/O or symlink error!)
        writeJournalAtomic0600(this.journalPath, cleared);
        this.lastJournal = cleared;
        persistedJournal = cloneJournal(cleared);
      }
      this.recoveryRequired = false;
      this.onRecoveryStateChanged?.(false, persistedJournal);
      return persistedJournal;
    });
  }

  private persistJournal(journal: WorkspaceRestoreJournal): void {
    journal.updatedAt = this.now();
    writeJournalAtomic0600(this.journalPath, journal);
    this.lastJournal = cloneJournal(journal);
  }

  private async executeRestoreInternal(
    request: WorkspaceRestoreRequest,
  ): Promise<WorkspaceRestoreResult> {
    const startedAt = this.now();
    const txId = `rtx_${startedAt}_${crypto.randomBytes(4).toString('hex')}`;
    const policy =
      request.ineligiblePolicy ??
      (request.kind === 'single_folder' ? 'fail_closed' : 'skip_ineligible');

    if (this.recoveryRequired) {
      const existing =
        this.lastJournal ??
        ({
          version: 1,
          txId,
          kind: request.kind,
          ...(request.checkpointId ? { checkpointId: request.checkpointId } : {}),
          status: 'recovery_required',
          startedAt,
          updatedAt: startedAt,
          targets: [],
          recoveryReason: 'Workspace requires explicit human recovery acknowledgment',
        } satisfies WorkspaceRestoreJournal);
      return {
        ok: false,
        txId: existing.txId,
        kind: request.kind,
        status: 'recovery_required',
        restoredTargets: [],
        skippedTargets: [],
        compensatedGrantIds: [],
        recoveryRequired: true,
        errorCode: 'RECOVERY_REQUIRED',
        errorMessage:
          existing.recoveryReason ??
          '工作区处于待人工恢复锁定状态 (recovery_required)，请先核对目录并确认恢复',
        journal: cloneJournal(existing),
      };
    }

    const journal: WorkspaceRestoreJournal = {
      version: 1,
      txId,
      kind: request.kind,
      ...(request.checkpointId ? { checkpointId: request.checkpointId } : {}),
      status: 'preparing',
      startedAt,
      updatedAt: startedAt,
      targets: [],
    };

    interface PreparedTarget {
      record: WorkspaceRestoreTargetRecord;
      grant: SharedFolderGrant;
      snapshotId: string;
      undoSnapshot?: FolderSnapshotMeta;
    }

    const eligibleTargets: PreparedTarget[] = [];
    const skippedTargets: WorkspaceSkippedTargetInfo[] = [];

    // 1. Preflight ALL targets (strict `grant.enabled && grant.mode === 'rw'` + snapshot existence)
    for (const rawTarget of request.targets) {
      const grant = this.resolveGrant(rawTarget.grantId);
      const fallbackMount = rawTarget.mountName || grant?.mountName || rawTarget.grantId;

      let skipReason: WorkspaceRestoreSkipReason | null = null;
      if (!grant) {
        skipReason = 'grant_missing';
      } else if (!grant.enabled) {
        skipReason = 'grant_disabled';
      } else if (grant.mode !== 'rw') {
        skipReason = 'grant_read_only';
      } else {
        const snaps = this.timeMachine.listSnapshots(grant.id);
        if (!snaps.some((s) => s.snapshotId === rawTarget.snapshotId)) {
          skipReason = 'snapshot_missing';
        }
      }

      if (skipReason) {
        const rec: WorkspaceRestoreTargetRecord = {
          grantId: rawTarget.grantId,
          mountName: fallbackMount,
          snapshotId: rawTarget.snapshotId,
          ...(grant ? { hostPath: grant.hostPath } : {}),
          status: 'skipped',
          skipReason,
          updatedAt: this.now(),
        };
        journal.targets.push(rec);
        skippedTargets.push({
          grantId: rawTarget.grantId,
          mountName: fallbackMount,
          snapshotId: rawTarget.snapshotId,
          reason: skipReason,
        });

        if (policy === 'fail_closed') {
          const errorCode = skipReasonToErrorCode(skipReason);
          const errorMessage = skipReasonToMessage(skipReason, fallbackMount);
          journal.status = 'rolled_back';
          journal.completedAt = this.now();
          journal.errorCode = errorCode;
          journal.errorMessage = errorMessage;
          this.persistJournal(journal);
          return {
            ok: false,
            txId,
            kind: request.kind,
            status: 'rolled_back',
            restoredTargets: [],
            skippedTargets,
            compensatedGrantIds: [],
            recoveryRequired: false,
            errorCode,
            errorMessage,
            journal: cloneJournal(journal),
          };
        }
        continue;
      }

      const verifiedGrant = grant!;
      const rec: WorkspaceRestoreTargetRecord = {
        grantId: verifiedGrant.id,
        mountName: verifiedGrant.mountName,
        snapshotId: rawTarget.snapshotId,
        hostPath: verifiedGrant.hostPath,
        status: 'pending',
        updatedAt: this.now(),
      };
      journal.targets.push(rec);
      eligibleTargets.push({
        record: rec,
        grant: verifiedGrant,
        snapshotId: rawTarget.snapshotId,
      });
    }

    // Codex P0-1 `'fail_all'` policy: if ANY target failed preflight, abort atomically BEFORE touching disk!
    if (policy === 'fail_all' && skippedTargets.length > 0) {
      const firstSkipped = skippedTargets[0]!;
      const errorCode = skipReasonToErrorCode(firstSkipped.reason);
      const blockedSummary = skippedTargets
        .map((s) => `${s.mountName} (${s.reason})`)
        .join(', ');
      const errorMessage =
        skippedTargets.length === 1
          ? skipReasonToMessage(firstSkipped.reason, firstSkipped.mountName)
          : `多目录一致性校验失败（fail_all），共 ${skippedTargets.length} 个目录不可恢复，已中止操作且未改动任何文件：${blockedSummary}`;
      journal.status = 'rolled_back';
      journal.completedAt = this.now();
      journal.errorCode = errorCode;
      journal.errorMessage = errorMessage;
      this.persistJournal(journal);
      return {
        ok: false,
        txId,
        kind: request.kind,
        status: 'rolled_back',
        restoredTargets: [],
        skippedTargets,
        compensatedGrantIds: [],
        recoveryRequired: false,
        errorCode,
        errorMessage,
        journal: cloneJournal(journal),
      };
    }

    // If ALL targets were skipped (or target list was empty), NEVER falsely report file restore success!
    if (eligibleTargets.length === 0) {
      journal.status = 'skipped_only';
      journal.completedAt = this.now();
      journal.errorCode = 'NO_TARGETS_RESTORED';
      journal.errorMessage =
        skippedTargets.length > 0
          ? '所有目标目录均已被跳过（缺失、已禁用或只读），未执行任何文件恢复'
          : '该检查点未关联可恢复的读写共享目录，未执行任何文件恢复';
      this.persistJournal(journal);
      return {
        ok: false,
        txId,
        kind: request.kind,
        status: 'skipped_only',
        restoredTargets: [],
        skippedTargets,
        compensatedGrantIds: [],
        recoveryRequired: false,
        errorCode: journal.errorCode,
        errorMessage: journal.errorMessage,
        journal: cloneJournal(journal),
      };
    }

    // 1.5 Verify active writers are quiescent BEFORE pinning/mutating anything
    if (request.assertWritersQuiescent) {
      try {
        await request.assertWritersQuiescent();
      } catch (err) {
        const errorCode = extractErrorCode(err) || 'WRITERS_NOT_QUIESCENT';
        const errorMessage = err instanceof Error ? err.message : String(err);
        journal.status = 'rolled_back';
        journal.completedAt = this.now();
        journal.errorCode = errorCode;
        journal.errorMessage = errorMessage;
        this.persistJournal(journal);
        return {
          ok: false,
          txId,
          kind: request.kind,
          status: 'rolled_back',
          restoredTargets: [],
          skippedTargets,
          compensatedGrantIds: [],
          recoveryRequired: false,
          errorCode,
          errorMessage,
          journal: cloneJournal(journal),
        };
      }
    }

    // 2. Write initial `preparing` journal and pre-pin undo snapshots for EVERY eligible target BEFORE mutating disk
    this.persistJournal(journal);
    try {
      for (const target of eligibleTargets) {
        const protectedIds = this.getProtectedSnapshotIds(target.grant.id, [target.snapshotId]);
        const undoSnap = await this.timeMachine.createSnapshot(
          target.grant,
          `pre-tx-undo-${txId}`,
          { protectedSnapshotIds: protectedIds },
        );
        target.undoSnapshot = undoSnap;
        target.record.undoSnapshotId = undoSnap.snapshotId;
        target.record.updatedAt = this.now();
      }
    } catch (err) {
      const errorCode = extractErrorCode(err);
      const errorMessage = `Pre-restore undo snapshot failed: ${err instanceof Error ? err.message : String(err)}`;
      journal.status = 'rolled_back';
      journal.completedAt = this.now();
      journal.errorCode = errorCode;
      journal.errorMessage = errorMessage;
      this.persistJournal(journal);
      return {
        ok: false,
        txId,
        kind: request.kind,
        status: 'rolled_back',
        restoredTargets: [],
        skippedTargets,
        compensatedGrantIds: [],
        recoveryRequired: false,
        errorCode,
        errorMessage,
        journal: cloneJournal(journal),
      };
    }

    // Transition write-ahead journal to `in_progress` (fsynced to disk) BEFORE touching folder #1
    journal.status = 'in_progress';
    this.persistJournal(journal);

    // 3. Execute restores sequentially, journaling progress after each target
    const completed: Array<{ target: PreparedTarget; result: RestoreSnapshotResult }> = [];
    let failedTarget: PreparedTarget | null = null;
    let failureErr: unknown = null;

    for (const target of eligibleTargets) {
      try {
        // Re-verify live grant immediately before restoring this target
        const liveGrant = this.resolveGrant(target.grant.id);
        if (!liveGrant) {
          throw new RestoreError(
            'RESTORE_IO_ERROR',
            `Grant "${target.grant.mountName}" was removed during restore transaction`,
            { hasMutatedDisk: false },
          );
        }
        if (!liveGrant.enabled || liveGrant.mode !== 'rw') {
          throw new RestoreError(
            'RESTORE_IO_ERROR',
            `Grant "${target.grant.mountName}" is no longer enabled RW during restore transaction`,
            { hasMutatedDisk: false },
          );
        }
        if (path.resolve(liveGrant.hostPath) !== path.resolve(target.grant.hostPath)) {
          throw new RestoreError(
            'RESTORE_DRIFT_CONFLICT',
            `Grant "${target.grant.mountName}" hostPath changed during restore transaction`,
            { hasMutatedDisk: false },
          );
        }

        const undoSnap = target.undoSnapshot!;
        const protectedIds = this.getProtectedSnapshotIds(liveGrant.id, [
          target.snapshotId,
          undoSnap.snapshotId,
        ]);
        const res = await this.timeMachine.restoreSnapshot(liveGrant, target.snapshotId, {
          protectedSnapshotIds: protectedIds,
          prePinnedUndoSnapshot: undoSnap,
          ...(request.beforeMutateTargetHook
            ? {
                beforeMutateHook: () =>
                  request.beforeMutateTargetHook!(liveGrant.id, target.snapshotId),
              }
            : {}),
          ...(request.afterMutateTargetBeforeVerifyHook
            ? {
                afterMutateBeforeVerifyHook: () =>
                  request.afterMutateTargetBeforeVerifyHook!(liveGrant.id, target.snapshotId),
              }
            : {}),
        });
        if (!res.verified) {
          throw new RestoreError(
            'RESTORE_VERIFY_FAILED',
            `Restore verification did not pass for "${liveGrant.mountName}"`,
            { hasMutatedDisk: true },
          );
        }
        if (this.onAfterTargetRestore) {
          await this.onAfterTargetRestore(liveGrant.id, target.snapshotId);
        }

        target.record.status = 'restored';
        target.record.verified = true;
        target.record.updatedAt = this.now();
        this.persistJournal(journal);
        completed.push({ target, result: res });
      } catch (err) {
        failedTarget = target;
        failureErr = err;
        target.record.status = 'failed';
        target.record.errorCode = extractErrorCode(err);
        target.record.errorMessage = err instanceof Error ? err.message : String(err);
        target.record.updatedAt = this.now();
        this.persistJournal(journal);
        break;
      }
    }

    // 4. All targets restored & verified -> COMMIT
    if (!failedTarget) {
      journal.status = 'committed';
      journal.completedAt = this.now();
      this.persistJournal(journal);
      return {
        ok: true,
        txId,
        kind: request.kind,
        status: 'committed',
        restoredTargets: completed.map(({ target, result }) => ({
          grantId: target.grant.id,
          mountName: target.grant.mountName,
          snapshotId: target.snapshotId,
          undoSnapshotId: target.undoSnapshot!.snapshotId,
          diff: result.diff,
          verified: result.verified,
        })),
        skippedTargets,
        compensatedGrantIds: [],
        recoveryRequired: false,
        journal: cloneJournal(journal),
      };
    }

    // 5. Partial/target failure -> Safe reverse-order compensation using pre-pinned undoSnapshotIds
    const primaryErrorCode = extractErrorCode(failureErr);
    const primaryErrorMessage =
      failureErr instanceof Error ? failureErr.message : String(failureErr);

    const targetsToCompensate: PreparedTarget[] = [];
    const compensationFailures: string[] = [];

    // Stage 5B P0-1: NEVER automatically overwrite a failing target that already mutated disk
    // (e.g. RESTORE_VERIFY_FAILED when a concurrent external save wrote A3 during final verification,
    // or mid-write I/O failure). We cannot prove the live bytes on that target belong exclusively to
    // this transaction, so preserve live files + undoSnapshot untouched, mark `compensation_failed`,
    // safely compensate previously completed `restored` targets with `expectedCurrentSnapshotId`,
    // and lock persistent `recovery_required: true`.
    const failedTargetMutatedDisk =
      failureErr instanceof RestoreError ? failureErr.hasMutatedDisk : true;
    if (failedTargetMutatedDisk) {
      const undoId = failedTarget.undoSnapshot?.snapshotId ?? 'none';
      const preserveReason = `Refused automatic rollback of mutated failing target (${primaryErrorCode}) to preserve potential concurrent external writes; live files and undoSnapshot "${undoId}" preserved for manual review`;
      failedTarget.record.status = 'compensation_failed';
      failedTarget.record.errorCode = primaryErrorCode;
      failedTarget.record.errorMessage = preserveReason;
      failedTarget.record.updatedAt = this.now();
      compensationFailures.push(`${failedTarget.grant.mountName}: ${preserveReason}`);
    }

    for (let i = completed.length - 1; i >= 0; i -= 1) {
      targetsToCompensate.push(completed[i]!.target);
    }

    if (targetsToCompensate.length === 0 && compensationFailures.length === 0) {
      journal.status = 'rolled_back';
      journal.completedAt = this.now();
      journal.errorCode = primaryErrorCode;
      journal.errorMessage = primaryErrorMessage;
      this.persistJournal(journal);
      return {
        ok: false,
        txId,
        kind: request.kind,
        status: 'rolled_back',
        restoredTargets: [],
        skippedTargets,
        compensatedGrantIds: [],
        recoveryRequired: false,
        errorCode: primaryErrorCode,
        errorMessage: primaryErrorMessage,
        journal: cloneJournal(journal),
      };
    }

    journal.status = 'compensating';
    journal.errorCode = primaryErrorCode;
    journal.errorMessage = primaryErrorMessage;
    this.persistJournal(journal);

    const compensatedGrantIds: string[] = [];

    for (const target of targetsToCompensate) {
      const undoSnap = target.undoSnapshot;
      if (!undoSnap) {
        target.record.status = 'compensation_failed';
        target.record.errorMessage = 'Missing pre-pinned undoSnapshotId for compensation';
        target.record.updatedAt = this.now();
        compensationFailures.push(`${target.grant.mountName}: missing undo snapshot`);
        this.persistJournal(journal);
        continue;
      }

      try {
        if (this.onBeforeCompensateTarget) {
          await this.onBeforeCompensateTarget(target.grant.id, undoSnap.snapshotId);
        }
        // Codex Appendix B + §7: NEVER fall back to stale `target.grant` — require live enabled RW grant at identical hostPath!
        const compGrant = this.resolveGrant(target.grant.id);
        if (!compGrant) {
          throw new Error(
            `Grant "${target.grant.mountName}" was removed before compensation; refusing unverified rollback`,
          );
        }
        if (!compGrant.enabled) {
          throw new Error(
            `Grant "${compGrant.mountName}" is disabled before compensation; refusing rollback`,
          );
        }
        if (compGrant.mode !== 'rw') {
          throw new Error(
            `Grant "${compGrant.mountName}" is read-only (RO) before compensation; refusing rollback`,
          );
        }
        if (path.resolve(compGrant.hostPath) !== path.resolve(target.grant.hostPath)) {
          throw new Error(
            `Grant "${compGrant.mountName}" hostPath changed before compensation; refusing rollback`,
          );
        }
        const protectedIds = this.getProtectedSnapshotIds(compGrant.id, [
          undoSnap.snapshotId,
          target.snapshotId,
        ]);
        // For any target that had completed `restored` -> verify live folder still matches `target.snapshotId`
        // before rolling back to `undoSnap` so concurrent external edits (e.g. `A3`) are NEVER overwritten!
        const expectedCurrentSnapshotId =
          target.record.status === 'restored' ? target.snapshotId : undefined;
        const compRes = await this.timeMachine.restoreSnapshot(compGrant, undoSnap.snapshotId, {
          protectedSnapshotIds: protectedIds,
          ...(expectedCurrentSnapshotId ? { expectedCurrentSnapshotId } : {}),
        });
        if (!compRes.verified) {
          throw new RestoreError(
            'RESTORE_VERIFY_FAILED',
            `Compensation restore verification failed for "${compGrant.mountName}"`,
            { hasMutatedDisk: true },
          );
        }
        target.record.status = 'compensated';
        target.record.updatedAt = this.now();
        compensatedGrantIds.push(compGrant.id);
        this.persistJournal(journal);
      } catch (compErr) {
        const compMsg = compErr instanceof Error ? compErr.message : String(compErr);
        target.record.status = 'compensation_failed';
        target.record.errorCode = extractErrorCode(compErr);
        target.record.errorMessage = compMsg;
        target.record.updatedAt = this.now();
        compensationFailures.push(`${target.grant.mountName}: ${compMsg}`);
        this.persistJournal(journal);
      }
    }

    if (compensationFailures.length > 0) {
      this.recoveryRequired = true;
      journal.status = 'recovery_required';
      journal.errorCode = 'RECOVERY_REQUIRED';
      journal.errorMessage = primaryErrorMessage;
      journal.recoveryReason = `Reverse compensation failed after restore error (${primaryErrorMessage}): ${compensationFailures.join('; ')}`;
      this.persistJournal(journal);
      this.onRecoveryStateChanged?.(true, cloneJournal(journal));
      return {
        ok: false,
        txId,
        kind: request.kind,
        status: 'recovery_required',
        restoredTargets: [],
        skippedTargets,
        compensatedGrantIds,
        recoveryRequired: true,
        errorCode: 'RECOVERY_REQUIRED',
        errorMessage: journal.recoveryReason,
        journal: cloneJournal(journal),
      };
    }

    journal.status = 'rolled_back';
    journal.completedAt = this.now();
    this.persistJournal(journal);
    return {
      ok: false,
      txId,
      kind: request.kind,
      status: 'rolled_back',
      restoredTargets: [],
      skippedTargets,
      compensatedGrantIds,
      recoveryRequired: false,
      errorCode: primaryErrorCode,
      errorMessage: primaryErrorMessage,
      journal: cloneJournal(journal),
    };
  }
}
