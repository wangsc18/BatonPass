/**
 * M0-6 · Durable Operation Log & Crash Recovery (`DurableOperationLog`).
 *
 * Implements the JSON durable operation log route with both Codex §2.1 P0 guardrails:
 *
 * Guardrail 1 — Persistent Intent Before Side Effects:
 * - Every write persists via Copy-on-Write (never mutating in-memory state before disk commits):
 *   1. Verify private `0o700` directory and non-symlink target.
 *   2. Write full JSON payload to a same-directory temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`).
 *   3. `fs.fchmodSync(fd, 0o600)` + `fs.fsyncSync(fd)` + `fs.closeSync(fd)`.
 *   4. Atomic `fs.renameSync(tmpPath, storePath)`.
 *   5. Parent directory durability: `fs.openSync(parentDir, O_RDONLY | O_DIRECTORY)` + `fs.fsyncSync(dirFd)` + `fs.closeSync(dirFd)`.
 * - Any write / fsync / rename / permission failure throws `OperationLogError('PERSISTENCE_FAILED')`
 *   immediately (fail-closed) and leaves in-memory state untouched so no side effect may proceed.
 * - Supports deterministic fault-injection hooks for crash-injection testing.
 * - Idempotency:
 *   - Same `txId` + identical canonical payload digest & immutable fields -> returns existing record.
 *   - Same `txId` + mismatched payload digest or altered intent fields -> throws `PAYLOAD_MISMATCH`.
 *   - Any new write targeting an `indeterminate_locked` `targetRef` -> throws `TARGET_LOCKED`.
 *
 * Guardrail 2 — Startup Reconciliation Before Re-Opening Writes (`reconcileOnStartup`):
 * - Replays unsettled intents (`intent_saved` | `publishing` | `published`) in chronological order.
 * - Proven not executed -> marks `cancelled` (`cancelled_not_executed`).
 * - Proven executed -> idempotently backfills missing `viewsToBackfill` (deduplicated by `txId`)
 *   and marks `reconciled` (`reconciled_backfilled`).
 * - Concurrent human edit (neither old nor candidate digest) or indeterminate / verification failure ->
 *   NEVER rolls back blindly, NEVER triggers outbound resend; locks `targetRef` (`indeterminate_locked`)
 *   while preserving both paths (`preservedCandidatePath`).
 * - Double-restart idempotency: two consecutive instantiations + `reconcileOnStartup` calls yield
 *   identical state, identical reports on lock/review status, and zero duplicate writes.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  OperationIntentRecord,
  OperationKind,
  OperationReconcileEntry,
  OperationReconcileReport,
  OperationSelectedObjectRef,
  OperationStatus,
  OperationViewBackfillTarget,
} from '@batonpass/protocol';
import { writeAllFdSync } from './fast-fs-client.js';
import { ensurePrivateUserDir } from './live-state.js';

export const DEFAULT_OPERATION_LOG_FILENAME = 'operation-log.json';
export const MAX_OPERATION_LOG_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap
export const MAX_OPERATION_LOG_RECORDS = 10_000;
const DEFAULT_MAX_OPERATION_LOG_RECORDS = 2_000;

const VALID_KINDS = new Set<OperationKind>([
  'host_edit_handback',
  'field_cherrypick',
  'candidate_publish',
  'delivery_dispatch',
]);

const VALID_STATUSES = new Set<OperationStatus>([
  'intent_saved',
  'publishing',
  'published',
  'reconciled',
  'cancelled',
  'indeterminate_locked',
  'failed',
]);

const UNSETTLED_STATUSES = new Set<OperationStatus>([
  'intent_saved',
  'publishing',
  'published',
]);

const VALID_VIEWS = new Set<OperationViewBackfillTarget>([
  'process_tree',
  'human_decisions',
  'delivery_manifest',
  'candidate_registry',
  'host_copy_session',
]);

export type OperationLogErrorCode =
  | 'INVALID_STORE'
  | 'INVALID_INTENT'
  | 'PAYLOAD_MISMATCH'
  | 'TARGET_LOCKED'
  | 'INTENT_NOT_FOUND'
  | 'INVALID_TRANSITION'
  | 'PERSISTENCE_FAILED'
  | 'CAPACITY_EXCEEDED';

export class OperationLogError extends Error {
  readonly code: OperationLogErrorCode;

  constructor(code: OperationLogErrorCode, message: string, opts?: { cause?: unknown }) {
    super(message, opts);
    this.name = 'OperationLogError';
    this.code = code;
  }
}

export type OperationPersistStage =
  | 'before_write_temp'
  | 'after_write_temp'
  | 'before_fsync_file'
  | 'after_fsync_file'
  | 'before_rename'
  | 'after_rename'
  | 'before_fsync_dir'
  | 'after_fsync_dir';

export type OperationPersistAction =
  | 'record_intent'
  | 'mark_publishing'
  | 'mark_published'
  | 'mark_view_backfilled'
  | 'mark_reconciled'
  | 'mark_cancelled'
  | 'mark_failed'
  | 'mark_indeterminate_locked'
  | 'unlock_target';

export interface OperationPersistFaultContext {
  stage: OperationPersistStage;
  action: OperationPersistAction;
  txId?: string;
  targetRef?: string;
  storePath: string;
  tmpPath?: string;
}

export interface OperationLogFaultHooks {
  /**
   * Invoked at every durability stage during atomic persistence.
   * Throw an Error from this hook to simulate disk errors, permission failures,
   * or mid-write crashes before or after fsync/rename.
   */
  onPersistStage?: (ctx: OperationPersistFaultContext) => void;
  /** Convenience hook invoked before opening/writing the staging temp file. */
  beforeWriteTemp?: (ctx: OperationPersistFaultContext) => void;
  /** Convenience hook invoked right before `fs.fsyncSync(fd)`. */
  beforeFsyncFile?: (ctx: OperationPersistFaultContext) => void;
  /** Convenience hook invoked right before `fs.renameSync(tmpPath, storePath)`. */
  beforeRename?: (ctx: OperationPersistFaultContext) => void;
  /** Convenience hook invoked right before parent directory `fs.fsyncSync(dirFd)`. */
  beforeFsyncDir?: (ctx: OperationPersistFaultContext) => void;
  /** Convenience hook invoked right after durable commit completes (e.g. simulate crash after persist). */
  afterPersist?: (ctx: Omit<OperationPersistFaultContext, 'stage' | 'tmpPath'>) => void;
}

export type DurableOperationLogOptions = (
  | { logDir: string; storePath?: string }
  | { logDir?: string; storePath: string }
) & {
  /** Maximum retained records (default 2000, capped at 10000). Active/locked records are never evicted. */
  maxRecords?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Optional fault-injection hooks for crash / I/O failure simulation. */
  faultHooks?: OperationLogFaultHooks;
};

export interface TargetLockRecord {
  targetRef: string;
  lockedByTxId: string;
  reason: string;
  preservedCandidatePath?: string;
  lockedAt: number;
}

export interface UnlockTargetResult {
  unlocked: boolean;
  targetRef: string;
  previousLock?: TargetLockRecord;
  resolvedAt: number;
  resolutionNote: string;
}

export interface RecordOperationIntentInput {
  /** Optional deterministic transaction ID (idempotency key); auto-generated if omitted. */
  txId?: string;
  kind: OperationKind;
  sourceRef?: string;
  targetRef: string;
  baselineDigest?: string;
  selectedObjects?: OperationSelectedObjectRef[];
  expectedWorkspaceRevision?: number;
  expectedGrantGeneration?: number;
  oldValueDigest?: string;
  candidateValueDigest?: string;
  candidatePath?: string;
  decisionRef?: string;
  viewsToBackfill?: OperationViewBackfillTarget[];
  /** External idempotency/message anchor (e.g. SMTP Message-ID or ERP businessId+idempotencyKey). */
  externalRef?: string;
  evidence?: string;
  /** Optional arbitrary payload included when auto-computing `payloadDigest`. */
  payload?: unknown;
  /** Optional pre-computed payload digest (validated non-empty string). */
  payloadDigest?: string;
}

export interface ListOperationIntentsFilter {
  kind?: OperationKind;
  status?: OperationStatus | readonly OperationStatus[];
  targetRef?: string;
  externalRef?: string;
  unsettledOnly?: boolean;
  /** Sort direction by insertion order (`'asc'` oldest-first default, `'desc'` newest-first). */
  order?: 'asc' | 'desc';
  limit?: number;
}

export type OperationObservedEffect =
  | 'not_executed'
  | 'executed'
  | 'concurrent_edit'
  | 'indeterminate';

export interface OperationVerificationCheck {
  /**
   * Explicit effect determination from inspecting live files, tree head, decisions, or remote state.
   * May be omitted when `observedTargetDigest` or `remoteReceipt` unambiguously determines the effect.
   */
  effect?: OperationObservedEffect;
  /**
   * Observed live digest of `targetRef` on disk / workspace (`null` if file does not exist).
   * Compared strictly against `intent.oldValueDigest` and `intent.candidateValueDigest`.
   */
  observedTargetDigest?: string | null;
  /**
   * Read-only remote lookup result for `delivery_dispatch`.
   * Startup verification MUST NEVER trigger outbound resends.
   */
  remoteReceipt?: {
    status: 'confirmed_exists' | 'confirmed_absent' | 'unknown';
    evidence?: string;
  };
  /** Optional supporting evidence string persisted on the intent record. */
  evidence?: string;
  /** Optional human-readable explanation persisted in the reconciliation report. */
  reason?: string;
  /** Optional candidate file path to preserve for human inspection if locked. */
  preservedCandidatePath?: string;
  /**
   * Views already confirmed present in their backing store (keyed by `txId`) prior to backfill,
   * so `reconcileOnStartup` records them as backfilled without invoking `backfillView` redundantly.
   */
  alreadyBackfilledViews?: readonly OperationViewBackfillTarget[];
}

export interface OperationStartupVerifier {
  /**
   * Inspect live target state, tree head, decision store, or read-only remote receipt for an
   * unsettled intent (`intent_saved` | `publishing` | `published`).
   */
  verifyIntent(
    intent: OperationIntentRecord,
  ): Promise<OperationVerificationCheck> | OperationVerificationCheck;

  /**
   * Idempotently backfill a missing view for an intent proven to have executed.
   * Called strictly once per missing `(intent.txId, view)` pair.
   */
  backfillView?(
    intent: OperationIntentRecord,
    view: OperationViewBackfillTarget,
  ):
    | Promise<{ backfilled?: boolean; evidence?: string } | void>
    | { backfilled?: boolean; evidence?: string }
    | void;
}

interface PersistedOperationLogFile {
  version: 1;
  intents: OperationIntentRecord[];
  lockedTargets: TargetLockRecord[];
}

// ---------------------------------------------------------------------------
// Canonical JSON & SHA-256 Digest Helpers
// ---------------------------------------------------------------------------

function canonicalizeValue(value: unknown, ancestors: Set<object>): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  const valueType = typeof value;
  if (valueType === 'boolean' || valueType === 'string') {
    return JSON.stringify(value);
  }
  if (valueType === 'number') {
    if (!Number.isFinite(value as number)) {
      return 'null';
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (valueType === 'bigint') {
    return JSON.stringify((value as bigint).toString());
  }
  if (valueType !== 'object') {
    return 'null';
  }

  const obj = value as Record<string, unknown>;
  if (ancestors.has(obj)) {
    throw new OperationLogError(
      'INVALID_INTENT',
      'Cannot compute canonical digest for circular object structure',
    );
  }

  // Respect standard toJSON() (e.g. Date, Buffer) while still canonicalizing the resulting value.
  if (typeof obj.toJSON === 'function') {
    ancestors.add(obj);
    try {
      const jsonVal = (obj.toJSON as () => unknown)();
      if (jsonVal !== obj) {
        return canonicalizeValue(jsonVal, ancestors);
      }
    } finally {
      ancestors.delete(obj);
    }
  }

  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        const el = obj[i];
        if (el === undefined || typeof el === 'function' || typeof el === 'symbol') {
          parts.push('null');
        } else {
          parts.push(canonicalizeValue(el, ancestors));
        }
      }
      return `[${parts.join(',')}]`;
    }

    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries: string[] = [];
    for (const key of keys) {
      const prop = obj[key];
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${canonicalizeValue(prop, ancestors)}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * Serializes any JSON-compatible value into a deterministic sorted-key canonical JSON string.
 */
export function canonicalizeJson(value: unknown): string {
  return canonicalizeValue(value, new Set<object>());
}

/**
 * Computes a deterministic SHA-256 hex digest over sorted-key canonical JSON.
 */
export function computeCanonicalDigest(value: unknown): string {
  const canonical = canonicalizeJson(value);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Read-only SHA-256 helper for startup verifiers inspecting target files on disk.
 * Returns `null` if the file does not exist (`ENOENT`); fails closed on symlinks or non-regular files.
 */
export function computeFileSha256(filePath: string): string | null {
  const resolved = path.resolve(filePath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Refusing symlink or non-regular file while hashing target: ${resolved}`,
    );
  }
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Validation & Cloning Helpers
// ---------------------------------------------------------------------------

function normalizeText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.includes('\0')) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeRequiredText(
  value: unknown,
  fieldName: string,
  maxLen: number,
): string {
  const clean = normalizeText(value, maxLen);
  if (!clean) {
    throw new OperationLogError(
      'INVALID_INTENT',
      `Field "${fieldName}" must be a non-empty string without NUL bytes`,
    );
  }
  return clean;
}

function normalizeNonNegInt(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new OperationLogError(
      'INVALID_INTENT',
      `Field "${fieldName}" must be a non-negative integer`,
    );
  }
  return value;
}

function normalizeViews(
  raw: readonly OperationViewBackfillTarget[] | undefined,
  fieldName: string,
): OperationViewBackfillTarget[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new OperationLogError('INVALID_INTENT', `Field "${fieldName}" must be an array`);
  }
  const seen = new Set<OperationViewBackfillTarget>();
  const result: OperationViewBackfillTarget[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_VIEWS.has(item as OperationViewBackfillTarget)) {
      throw new OperationLogError(
        'INVALID_INTENT',
        `Invalid view target "${String(item)}" in "${fieldName}"`,
      );
    }
    const view = item as OperationViewBackfillTarget;
    if (!seen.has(view)) {
      seen.add(view);
      result.push(view);
    }
  }
  return result;
}

function normalizeSelectedObjects(
  raw: readonly OperationSelectedObjectRef[] | undefined,
): OperationSelectedObjectRef[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new OperationLogError('INVALID_INTENT', 'Field "selectedObjects" must be an array');
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new OperationLogError(
        'INVALID_INTENT',
        `selectedObjects[${idx}] must be an object`,
      );
    }
    const visitId = normalizeRequiredText(item.visitId, `selectedObjects[${idx}].visitId`, 128);
    const companyId = normalizeRequiredText(
      item.companyId,
      `selectedObjects[${idx}].companyId`,
      128,
    );
    let fields: string[] | undefined;
    if (item.fields !== undefined) {
      if (!Array.isArray(item.fields)) {
        throw new OperationLogError(
          'INVALID_INTENT',
          `selectedObjects[${idx}].fields must be an array`,
        );
      }
      const dedup = new Set<string>();
      fields = [];
      for (const f of item.fields) {
        const cleanF = normalizeRequiredText(f, `selectedObjects[${idx}].fields[]`, 128);
        if (!dedup.has(cleanF)) {
          dedup.add(cleanF);
          fields.push(cleanF);
        }
      }
    }
    return {
      visitId,
      companyId,
      ...(fields !== undefined ? { fields } : {}),
    };
  });
}

function cloneSelectedObjects(
  objs: readonly OperationSelectedObjectRef[] | undefined,
): OperationSelectedObjectRef[] | undefined {
  if (!objs) return undefined;
  return objs.map((o) => ({
    visitId: o.visitId,
    companyId: o.companyId,
    ...(o.fields !== undefined ? { fields: [...o.fields] } : {}),
  }));
}

function cloneIntent(rec: OperationIntentRecord): OperationIntentRecord {
  return {
    version: 1,
    txId: rec.txId,
    kind: rec.kind,
    status: rec.status,
    payloadDigest: rec.payloadDigest,
    ...(rec.sourceRef !== undefined ? { sourceRef: rec.sourceRef } : {}),
    targetRef: rec.targetRef,
    ...(rec.baselineDigest !== undefined ? { baselineDigest: rec.baselineDigest } : {}),
    ...(rec.selectedObjects !== undefined
      ? { selectedObjects: cloneSelectedObjects(rec.selectedObjects) }
      : {}),
    ...(rec.expectedWorkspaceRevision !== undefined
      ? { expectedWorkspaceRevision: rec.expectedWorkspaceRevision }
      : {}),
    ...(rec.expectedGrantGeneration !== undefined
      ? { expectedGrantGeneration: rec.expectedGrantGeneration }
      : {}),
    ...(rec.oldValueDigest !== undefined ? { oldValueDigest: rec.oldValueDigest } : {}),
    ...(rec.candidateValueDigest !== undefined
      ? { candidateValueDigest: rec.candidateValueDigest }
      : {}),
    ...(rec.candidatePath !== undefined ? { candidatePath: rec.candidatePath } : {}),
    ...(rec.decisionRef !== undefined ? { decisionRef: rec.decisionRef } : {}),
    viewsToBackfill: [...rec.viewsToBackfill],
    backfilledViews: [...rec.backfilledViews],
    ...(rec.externalRef !== undefined ? { externalRef: rec.externalRef } : {}),
    ...(rec.evidence !== undefined ? { evidence: rec.evidence } : {}),
    ...(rec.errorReason !== undefined ? { errorReason: rec.errorReason } : {}),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

function normalizeFsLockPath(targetRef: string): string | null {
  if (!path.isAbsolute(targetRef)) return null;
  let resolved = path.resolve(targetRef);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Keep path.resolve() result when target no longer exists on disk
  }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized;
}

function doFsLockPathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === '/' || b === '/') return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function cloneTargetLock(lock: TargetLockRecord): TargetLockRecord {
  return {
    targetRef: lock.targetRef,
    lockedByTxId: lock.lockedByTxId,
    reason: lock.reason,
    ...(lock.preservedCandidatePath !== undefined
      ? { preservedCandidatePath: lock.preservedCandidatePath }
      : {}),
    lockedAt: lock.lockedAt,
  };
}

function buildCanonicalImmutableFields(rec: {
  kind: OperationKind;
  sourceRef?: string;
  targetRef: string;
  baselineDigest?: string;
  selectedObjects?: OperationSelectedObjectRef[];
  expectedWorkspaceRevision?: number;
  expectedGrantGeneration?: number;
  oldValueDigest?: string;
  candidateValueDigest?: string;
  candidatePath?: string;
  decisionRef?: string;
  viewsToBackfill: OperationViewBackfillTarget[];
  externalRef?: string;
}): Record<string, unknown> {
  return {
    kind: rec.kind,
    ...(rec.sourceRef !== undefined ? { sourceRef: rec.sourceRef } : {}),
    targetRef: rec.targetRef,
    ...(rec.baselineDigest !== undefined ? { baselineDigest: rec.baselineDigest } : {}),
    ...(rec.selectedObjects !== undefined
      ? {
          selectedObjects: rec.selectedObjects.map((o) => ({
            visitId: o.visitId,
            companyId: o.companyId,
            ...(o.fields !== undefined ? { fields: [...o.fields].sort() } : {}),
          })),
        }
      : {}),
    ...(rec.expectedWorkspaceRevision !== undefined
      ? { expectedWorkspaceRevision: rec.expectedWorkspaceRevision }
      : {}),
    ...(rec.expectedGrantGeneration !== undefined
      ? { expectedGrantGeneration: rec.expectedGrantGeneration }
      : {}),
    ...(rec.oldValueDigest !== undefined ? { oldValueDigest: rec.oldValueDigest } : {}),
    ...(rec.candidateValueDigest !== undefined
      ? { candidateValueDigest: rec.candidateValueDigest }
      : {}),
    ...(rec.candidatePath !== undefined ? { candidatePath: rec.candidatePath } : {}),
    ...(rec.decisionRef !== undefined ? { decisionRef: rec.decisionRef } : {}),
    viewsToBackfill: [...rec.viewsToBackfill].sort(),
    ...(rec.externalRef !== undefined ? { externalRef: rec.externalRef } : {}),
  };
}

function validateLoadedIntent(raw: unknown, idx: number): OperationIntentRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Operation log entry [${idx}] is not a valid object`,
    );
  }
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Operation log entry [${idx}] has unsupported version: ${String(r.version)}`,
    );
  }
  const txId = normalizeText(r.txId, 128);
  const targetRef = normalizeText(r.targetRef, 2048);
  const payloadDigest = normalizeText(r.payloadDigest, 256);
  if (!txId || !targetRef || !payloadDigest) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Operation log entry [${idx}] is missing required txId/targetRef/payloadDigest`,
    );
  }
  if (typeof r.kind !== 'string' || !VALID_KINDS.has(r.kind as OperationKind)) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Operation log entry [${idx}] has invalid kind: ${String(r.kind)}`,
    );
  }
  if (typeof r.status !== 'string' || !VALID_STATUSES.has(r.status as OperationStatus)) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Operation log entry [${idx}] has invalid status: ${String(r.status)}`,
    );
  }
  if (
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Operation log entry [${idx}] has invalid timestamps`,
    );
  }

  if (!Array.isArray(r.viewsToBackfill) || !Array.isArray(r.backfilledViews)) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Operation log entry [${idx}] is missing viewsToBackfill/backfilledViews arrays`,
    );
  }

  let viewsToBackfill: OperationViewBackfillTarget[];
  let backfilledViews: OperationViewBackfillTarget[];
  let selectedObjects: OperationSelectedObjectRef[] | undefined;
  let expectedWorkspaceRevision: number | undefined;
  let expectedGrantGeneration: number | undefined;
  try {
    viewsToBackfill = normalizeViews(
      r.viewsToBackfill as OperationViewBackfillTarget[] | undefined,
      'viewsToBackfill',
    );
    backfilledViews = normalizeViews(
      r.backfilledViews as OperationViewBackfillTarget[] | undefined,
      'backfilledViews',
    );
    selectedObjects = normalizeSelectedObjects(
      r.selectedObjects as OperationSelectedObjectRef[] | undefined,
    );
    expectedWorkspaceRevision = normalizeNonNegInt(
      r.expectedWorkspaceRevision,
      'expectedWorkspaceRevision',
    );
    expectedGrantGeneration = normalizeNonNegInt(
      r.expectedGrantGeneration,
      'expectedGrantGeneration',
    );
  } catch (err) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Operation log entry [${idx}] failed schema validation: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  const sourceRef = normalizeText(r.sourceRef, 2048);
  const baselineDigest = normalizeText(r.baselineDigest, 256);
  const oldValueDigest = normalizeText(r.oldValueDigest, 256);
  const candidateValueDigest = normalizeText(r.candidateValueDigest, 256);
  const candidatePath = normalizeText(r.candidatePath, 2048);
  const decisionRef = normalizeText(r.decisionRef, 256);
  const externalRef = normalizeText(r.externalRef, 512);
  const evidence = normalizeText(r.evidence, 2048);
  const errorReason = normalizeText(r.errorReason, 2048);

  return {
    version: 1,
    txId,
    kind: r.kind as OperationKind,
    status: r.status as OperationStatus,
    payloadDigest,
    ...(sourceRef !== undefined ? { sourceRef } : {}),
    targetRef,
    ...(baselineDigest !== undefined ? { baselineDigest } : {}),
    ...(selectedObjects !== undefined ? { selectedObjects } : {}),
    ...(expectedWorkspaceRevision !== undefined ? { expectedWorkspaceRevision } : {}),
    ...(expectedGrantGeneration !== undefined ? { expectedGrantGeneration } : {}),
    ...(oldValueDigest !== undefined ? { oldValueDigest } : {}),
    ...(candidateValueDigest !== undefined ? { candidateValueDigest } : {}),
    ...(candidatePath !== undefined ? { candidatePath } : {}),
    ...(decisionRef !== undefined ? { decisionRef } : {}),
    viewsToBackfill,
    backfilledViews,
    ...(externalRef !== undefined ? { externalRef } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(errorReason !== undefined ? { errorReason } : {}),
    createdAt: Math.floor(r.createdAt),
    updatedAt: Math.floor(r.updatedAt),
  };
}

function validateLoadedLock(raw: unknown, idx: number): TargetLockRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Locked target entry [${idx}] is not a valid object`,
    );
  }
  const r = raw as Record<string, unknown>;
  const targetRef = normalizeText(r.targetRef, 2048);
  const lockedByTxId = normalizeText(r.lockedByTxId, 128);
  const reason = normalizeText(r.reason, 2048);
  if (!targetRef || !lockedByTxId || !reason) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Locked target entry [${idx}] is missing targetRef/lockedByTxId/reason`,
    );
  }
  if (typeof r.lockedAt !== 'number' || !Number.isFinite(r.lockedAt)) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Locked target entry [${idx}] has invalid lockedAt`,
    );
  }
  const preservedCandidatePath = normalizeText(r.preservedCandidatePath, 2048);
  return {
    targetRef,
    lockedByTxId,
    reason,
    ...(preservedCandidatePath !== undefined ? { preservedCandidatePath } : {}),
    lockedAt: Math.floor(r.lockedAt),
  };
}

// ---------------------------------------------------------------------------
// Strict 0o700 / 0o600 Durable Atomic Disk I/O (Guardrail 1)
// ---------------------------------------------------------------------------

function invokePersistHook(
  hooks: OperationLogFaultHooks | undefined,
  ctx: OperationPersistFaultContext,
): void {
  if (!hooks) return;
  hooks.onPersistStage?.(ctx);
  if (ctx.stage === 'before_write_temp') {
    hooks.beforeWriteTemp?.(ctx);
  } else if (ctx.stage === 'before_fsync_file') {
    hooks.beforeFsyncFile?.(ctx);
  } else if (ctx.stage === 'before_rename') {
    hooks.beforeRename?.(ctx);
  } else if (ctx.stage === 'before_fsync_dir') {
    hooks.beforeFsyncDir?.(ctx);
  }
}

function ensurePrivateLogDirStrict(dirPath: string): string {
  try {
    return ensurePrivateUserDir(dirPath);
  } catch (err) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Invalid operation log directory "${dirPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

function readOperationLogStrict0600(storePath: string): PersistedOperationLogFile | null {
  const resolvedPath = path.resolve(storePath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw new OperationLogError(
      'INVALID_STORE',
      `Failed to stat operation log "${resolvedPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new OperationLogError(
      'INVALID_STORE',
      `Refusing unsafe operation log (symlink or non-file): ${resolvedPath}`,
    );
  }
  if (typeof process.getuid === 'function') {
    if (lst.uid !== process.getuid()) {
      throw new OperationLogError(
        'INVALID_STORE',
        `Operation log "${resolvedPath}" is not owned by current user`,
      );
    }
    if ((lst.mode & 0o077) !== 0) {
      throw new OperationLogError(
        'INVALID_STORE',
        `Operation log "${resolvedPath}" has overly broad permissions (0${(lst.mode & 0o777).toString(8)}); expected 0600`,
      );
    }
  }

  const fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_OPERATION_LOG_BYTES) {
      throw new OperationLogError(
        'INVALID_STORE',
        `Operation log invalid or exceeds ${MAX_OPERATION_LOG_BYTES} bytes`,
      );
    }
    const raw = fs.readFileSync(fd, 'utf8');
    let parsed: Partial<PersistedOperationLogFile>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedOperationLogFile>;
    } catch (parseErr) {
      throw new OperationLogError(
        'INVALID_STORE',
        `Corrupted operation log JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        { cause: parseErr },
      );
    }
    if (
      !parsed ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.intents) ||
      !Array.isArray(parsed.lockedTargets)
    ) {
      throw new OperationLogError(
        'INVALID_STORE',
        'Operation log schema validation failed (expected version=1, intents[], lockedTargets[])',
      );
    }
    return {
      version: 1,
      intents: parsed.intents.map((entry, idx) => validateLoadedIntent(entry, idx)),
      lockedTargets: parsed.lockedTargets.map((entry, idx) => validateLoadedLock(entry, idx)),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function writeOperationLogAtomicDurable0600(
  storePath: string,
  data: PersistedOperationLogFile,
  meta: {
    action: OperationPersistAction;
    txId?: string;
    targetRef?: string;
    faultHooks?: OperationLogFaultHooks;
  },
): void {
  const resolvedPath = path.resolve(storePath);
  const parentDir = ensurePrivateLogDirStrict(path.dirname(resolvedPath));

  // Fail closed if existing store target is a symlink, non-file, or foreign-owned.
  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new OperationLogError(
        'INVALID_STORE',
        `Refusing unsafe operation log target (symlink or non-file): ${resolvedPath}`,
      );
    }
    if (typeof process.getuid === 'function' && existing.uid !== process.getuid()) {
      throw new OperationLogError(
        'INVALID_STORE',
        `Refusing to overwrite operation log owned by another user: ${resolvedPath}`,
      );
    }
  } catch (err) {
    if (err instanceof OperationLogError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new OperationLogError(
        'PERSISTENCE_FAILED',
        `Unable to inspect operation log target "${resolvedPath}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
  if (payload.length > MAX_OPERATION_LOG_BYTES) {
    throw new OperationLogError(
      'CAPACITY_EXCEEDED',
      `Operation log serialized payload exceeds ${MAX_OPERATION_LOG_BYTES} bytes`,
    );
  }

  const tmpPath = path.join(
    parentDir,
    `.operation-log.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  const baseCtx = {
    action: meta.action,
    ...(meta.txId !== undefined ? { txId: meta.txId } : {}),
    ...(meta.targetRef !== undefined ? { targetRef: meta.targetRef } : {}),
    storePath: resolvedPath,
    tmpPath,
  };

  let fd: number | null = null;
  let renamed = false;
  try {
    // 1. Write same-directory temp file (0o600, O_EXCL | O_NOFOLLOW)
    invokePersistHook(meta.faultHooks, { ...baseCtx, stage: 'before_write_temp' });
    fd = fs.openSync(tmpPath, openFlags, 0o600);
    writeAllFdSync(fd, payload, payload.length);
    if (typeof process.getuid === 'function') {
      fs.fchmodSync(fd, 0o600);
    }
    invokePersistHook(meta.faultHooks, { ...baseCtx, stage: 'after_write_temp' });

    // 2. fsync staging file descriptor before closing
    invokePersistHook(meta.faultHooks, { ...baseCtx, stage: 'before_fsync_file' });
    fs.fsyncSync(fd);
    invokePersistHook(meta.faultHooks, { ...baseCtx, stage: 'after_fsync_file' });

    fs.closeSync(fd);
    fd = null;

    // 3. Atomic rename over target file
    invokePersistHook(meta.faultHooks, { ...baseCtx, stage: 'before_rename' });
    fs.renameSync(tmpPath, resolvedPath);
    renamed = true;
    invokePersistHook(meta.faultHooks, { ...baseCtx, stage: 'after_rename' });

    // 4. Parent directory fsync to make directory entry update crash-durable
    invokePersistHook(meta.faultHooks, { ...baseCtx, stage: 'before_fsync_dir' });
    const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0);
    const dirFd = fs.openSync(parentDir, dirFlags);
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
    invokePersistHook(meta.faultHooks, { ...baseCtx, stage: 'after_fsync_dir' });
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close during error unwind
      }
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup of uncommitted staging file
      }
    }
    if (err instanceof OperationLogError) {
      throw err;
    }
    throw new OperationLogError(
      'PERSISTENCE_FAILED',
      `Durable operation log persistence failed during "${meta.action}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

// ---------------------------------------------------------------------------
// DurableOperationLog Implementation
// ---------------------------------------------------------------------------

export class DurableOperationLog {
  private readonly logDir: string;
  private readonly storePath: string;
  private readonly maxRecords: number;
  private readonly now: () => number;
  private readonly faultHooks?: OperationLogFaultHooks;

  private readonly intents = new Map<string, OperationIntentRecord>();
  private readonly order: string[] = [];
  private readonly lockedTargets = new Map<string, TargetLockRecord>();
  private reconciling = false;

  constructor(opts: DurableOperationLogOptions) {
    if (!opts || (!opts.logDir && !opts.storePath)) {
      throw new OperationLogError(
        'INVALID_STORE',
        'DurableOperationLog requires "logDir" or "storePath"',
      );
    }

    const resolvedStorePath = opts.storePath
      ? opts.logDir
        ? path.resolve(opts.logDir, opts.storePath)
        : path.resolve(opts.storePath)
      : path.resolve(opts.logDir!, DEFAULT_OPERATION_LOG_FILENAME);

    const resolvedLogDir = opts.logDir
      ? path.resolve(opts.logDir)
      : path.dirname(resolvedStorePath);

    // Ensure 0o700 private directories exist and fail closed on symlinks / broad perms.
    this.logDir = ensurePrivateLogDirStrict(resolvedLogDir);
    const storeParentDir = path.dirname(resolvedStorePath);
    if (storeParentDir !== this.logDir) {
      ensurePrivateLogDirStrict(storeParentDir);
    }
    this.storePath = resolvedStorePath;

    this.maxRecords = Math.max(
      1,
      Math.min(
        MAX_OPERATION_LOG_RECORDS,
        Math.floor(opts.maxRecords ?? DEFAULT_MAX_OPERATION_LOG_RECORDS),
      ),
    );
    this.now = opts.now ?? (() => Date.now());
    this.faultHooks = opts.faultHooks;

    this.loadFromDisk();
  }

  getLogDir(): string {
    return this.logDir;
  }

  getStorePath(): string {
    return this.storePath;
  }

  private loadFromDisk(): void {
    const loaded = readOperationLogStrict0600(this.storePath);
    if (!loaded) return;
    for (const intent of loaded.intents) {
      if (this.intents.has(intent.txId)) {
        throw new OperationLogError(
          'INVALID_STORE',
          `Duplicate txId "${intent.txId}" found in persisted operation log`,
        );
      }
      this.intents.set(intent.txId, cloneIntent(intent));
      this.order.push(intent.txId);
    }
    for (const lock of loaded.lockedTargets) {
      this.lockedTargets.set(lock.targetRef, cloneTargetLock(lock));
    }
  }

  /**
   * Copy-on-Write persist-first commit: writes, fsyncs, renames, and fsyncs the parent directory
   * BEFORE replacing in-memory Maps. Any I/O failure leaves in-memory state 100% clean.
   */
  private commitCandidateState(
    nextIntents: Map<string, OperationIntentRecord>,
    nextOrder: string[],
    nextLockedTargets: Map<string, TargetLockRecord>,
    meta: {
      action: OperationPersistAction;
      txId?: string;
      targetRef?: string;
    },
  ): void {
    const persistedIntents = nextOrder
      .map((id) => nextIntents.get(id))
      .filter((rec): rec is OperationIntentRecord => Boolean(rec))
      .map(cloneIntent);

    const persistedLocks = Array.from(nextLockedTargets.values())
      .sort((a, b) => (a.targetRef < b.targetRef ? -1 : a.targetRef > b.targetRef ? 1 : 0))
      .map(cloneTargetLock);

    const payload: PersistedOperationLogFile = {
      version: 1,
      intents: persistedIntents,
      lockedTargets: persistedLocks,
    };

    writeOperationLogAtomicDurable0600(this.storePath, payload, {
      ...meta,
      faultHooks: this.faultHooks,
    });

    // Disk commit succeeded — atomically swap in-memory state.
    this.intents.clear();
    for (const [k, v] of nextIntents.entries()) {
      this.intents.set(k, v);
    }
    this.order.length = 0;
    this.order.push(...nextOrder);
    this.lockedTargets.clear();
    for (const [k, v] of nextLockedTargets.entries()) {
      this.lockedTargets.set(k, v);
    }

    this.faultHooks?.afterPersist?.({
      action: meta.action,
      ...(meta.txId !== undefined ? { txId: meta.txId } : {}),
      ...(meta.targetRef !== undefined ? { targetRef: meta.targetRef } : {}),
      storePath: this.storePath,
    });
  }

  private requireIntent(txId: string): OperationIntentRecord {
    const cleanTxId = normalizeRequiredText(txId, 'txId', 128);
    const existing = this.intents.get(cleanTxId);
    if (!existing) {
      throw new OperationLogError(
        'INTENT_NOT_FOUND',
        `Operation intent "${cleanTxId}" does not exist`,
      );
    }
    return existing;
  }

  private findBlockingLock(targetRef: string): TargetLockRecord | undefined {
    const exact = this.lockedTargets.get(targetRef);
    if (exact) return exact;
    const candNorm = normalizeFsLockPath(targetRef);
    if (!candNorm) return undefined;
    for (const lock of this.lockedTargets.values()) {
      const lockNorm = normalizeFsLockPath(lock.targetRef);
      if (lockNorm && doFsLockPathsOverlap(candNorm, lockNorm)) {
        return lock;
      }
    }
    return undefined;
  }

  private assertTargetUnlocked(targetRef: string, context: string): void {
    const lock = this.findBlockingLock(targetRef);
    if (lock) {
      throw new OperationLogError(
        'TARGET_LOCKED',
        `Refusing ${context}: target "${targetRef}" is indeterminate_locked by tx "${lock.lockedByTxId}" on "${lock.targetRef}" (${lock.reason})`,
      );
    }
  }

  /**
   * Guardrail 1: Persist an operation intent BEFORE executing any visible side effect.
   *
   * Idempotency & safety rules:
   * - Existing `txId` + identical `payloadDigest` & immutable fields -> returns existing record.
   * - Existing `txId` + mismatched `payloadDigest` or altered fields -> throws `PAYLOAD_MISMATCH`.
   * - New write against a locked `targetRef` (`indeterminate_locked`) -> throws `TARGET_LOCKED`.
   */
  recordIntent(input: RecordOperationIntentInput): OperationIntentRecord {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new OperationLogError('INVALID_INTENT', 'Intent input must be an object');
    }
    if (typeof input.kind !== 'string' || !VALID_KINDS.has(input.kind)) {
      throw new OperationLogError('INVALID_INTENT', `Unsupported operation kind: ${String(input.kind)}`);
    }

    const txId =
      input.txId !== undefined
        ? normalizeRequiredText(input.txId, 'txId', 128)
        : `tx_${crypto.randomBytes(12).toString('hex')}`;
    const targetRef = normalizeRequiredText(input.targetRef, 'targetRef', 2048);
    const sourceRef =
      input.sourceRef !== undefined
        ? normalizeRequiredText(input.sourceRef, 'sourceRef', 2048)
        : undefined;
    const baselineDigest =
      input.baselineDigest !== undefined
        ? normalizeRequiredText(input.baselineDigest, 'baselineDigest', 256)
        : undefined;
    const selectedObjects = normalizeSelectedObjects(input.selectedObjects);
    const expectedWorkspaceRevision = normalizeNonNegInt(
      input.expectedWorkspaceRevision,
      'expectedWorkspaceRevision',
    );
    const expectedGrantGeneration = normalizeNonNegInt(
      input.expectedGrantGeneration,
      'expectedGrantGeneration',
    );
    const oldValueDigest =
      input.oldValueDigest !== undefined
        ? normalizeRequiredText(input.oldValueDigest, 'oldValueDigest', 256)
        : undefined;
    const candidateValueDigest =
      input.candidateValueDigest !== undefined
        ? normalizeRequiredText(input.candidateValueDigest, 'candidateValueDigest', 256)
        : undefined;
    const candidatePath =
      input.candidatePath !== undefined
        ? normalizeRequiredText(input.candidatePath, 'candidatePath', 2048)
        : undefined;
    const decisionRef =
      input.decisionRef !== undefined
        ? normalizeRequiredText(input.decisionRef, 'decisionRef', 256)
        : undefined;
    const viewsToBackfill = normalizeViews(input.viewsToBackfill, 'viewsToBackfill');
    const externalRef =
      input.externalRef !== undefined
        ? normalizeRequiredText(input.externalRef, 'externalRef', 512)
        : undefined;
    const evidence =
      input.evidence !== undefined
        ? normalizeRequiredText(input.evidence, 'evidence', 2048)
        : undefined;

    const canonicalImmutable = buildCanonicalImmutableFields({
      kind: input.kind,
      sourceRef,
      targetRef,
      baselineDigest,
      selectedObjects,
      expectedWorkspaceRevision,
      expectedGrantGeneration,
      oldValueDigest,
      candidateValueDigest,
      candidatePath,
      decisionRef,
      viewsToBackfill,
      externalRef,
    });

    const payloadDigest =
      input.payloadDigest !== undefined
        ? normalizeRequiredText(input.payloadDigest, 'payloadDigest', 256)
        : computeCanonicalDigest(
            input.payload !== undefined
              ? { ...canonicalImmutable, payload: input.payload }
              : canonicalImmutable,
          );

    // Idempotency check for existing txId
    const existing = this.intents.get(txId);
    if (existing) {
      if (existing.payloadDigest !== payloadDigest) {
        throw new OperationLogError(
          'PAYLOAD_MISMATCH',
          `Refusing replay of tx "${txId}" with mismatched payloadDigest (${payloadDigest} !== ${existing.payloadDigest})`,
        );
      }
      const existingCanonical = computeCanonicalDigest(buildCanonicalImmutableFields(existing));
      const incomingCanonical = computeCanonicalDigest(canonicalImmutable);
      if (existingCanonical !== incomingCanonical) {
        throw new OperationLogError(
          'PAYLOAD_MISMATCH',
          `Refusing replay of tx "${txId}" with altered immutable intent fields`,
        );
      }
      return cloneIntent(existing);
    }

    // Reject ANY new write operation when targetRef is indeterminate_locked.
    this.assertTargetUnlocked(targetRef, `recordIntent("${txId}")`);

    const ts = this.now();
    const record: OperationIntentRecord = {
      version: 1,
      txId,
      kind: input.kind,
      status: 'intent_saved',
      payloadDigest,
      ...(sourceRef !== undefined ? { sourceRef } : {}),
      targetRef,
      ...(baselineDigest !== undefined ? { baselineDigest } : {}),
      ...(selectedObjects !== undefined ? { selectedObjects } : {}),
      ...(expectedWorkspaceRevision !== undefined ? { expectedWorkspaceRevision } : {}),
      ...(expectedGrantGeneration !== undefined ? { expectedGrantGeneration } : {}),
      ...(oldValueDigest !== undefined ? { oldValueDigest } : {}),
      ...(candidateValueDigest !== undefined ? { candidateValueDigest } : {}),
      ...(candidatePath !== undefined ? { candidatePath } : {}),
      ...(decisionRef !== undefined ? { decisionRef } : {}),
      viewsToBackfill,
      backfilledViews: [],
      ...(externalRef !== undefined ? { externalRef } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      createdAt: ts,
      updatedAt: ts,
    };

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    const nextOrder = [...this.order];
    const nextLocks = new Map<string, TargetLockRecord>(this.lockedTargets);

    while (nextOrder.length >= this.maxRecords) {
      // Never evict unsettled intents or intents currently holding an active target lock.
      const evictIdx = nextOrder.findIndex((id) => {
        const rec = nextIntents.get(id);
        if (!rec) return true;
        if (UNSETTLED_STATUSES.has(rec.status)) return false;
        if (
          rec.status === 'indeterminate_locked' &&
          nextLocks.get(rec.targetRef)?.lockedByTxId === rec.txId
        ) {
          return false;
        }
        return true;
      });
      if (evictIdx === -1) {
        throw new OperationLogError(
          'CAPACITY_EXCEEDED',
          `Operation log capacity (${this.maxRecords}) exhausted by active or locked intents`,
        );
      }
      const [evictedId] = nextOrder.splice(evictIdx, 1);
      if (evictedId) nextIntents.delete(evictedId);
    }

    nextIntents.set(txId, record);
    nextOrder.push(txId);

    this.commitCandidateState(nextIntents, nextOrder, nextLocks, {
      action: 'record_intent',
      txId,
      targetRef,
    });
    return cloneIntent(record);
  }

  markPublishing(txId: string, evidence?: string): OperationIntentRecord {
    const existing = this.requireIntent(txId);
    this.assertTargetUnlocked(existing.targetRef, `markPublishing("${existing.txId}")`);

    if (existing.status === 'publishing') {
      if (evidence === undefined) {
        return cloneIntent(existing);
      }
    } else if (existing.status !== 'intent_saved') {
      throw new OperationLogError(
        'INVALID_TRANSITION',
        `Cannot mark tx "${existing.txId}" publishing from status "${existing.status}"`,
      );
    }

    const cleanEvidence =
      evidence !== undefined ? normalizeRequiredText(evidence, 'evidence', 2048) : existing.evidence;
    const updated: OperationIntentRecord = {
      ...cloneIntent(existing),
      status: 'publishing',
      ...(cleanEvidence !== undefined ? { evidence: cleanEvidence } : {}),
      updatedAt: this.now(),
    };

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    nextIntents.set(existing.txId, updated);
    this.commitCandidateState(nextIntents, [...this.order], new Map(this.lockedTargets), {
      action: 'mark_publishing',
      txId: existing.txId,
      targetRef: existing.targetRef,
    });
    return cloneIntent(updated);
  }

  markPublished(
    txId: string,
    evidence?: string,
    opts?: { externalRef?: string },
  ): OperationIntentRecord {
    const existing = this.requireIntent(txId);
    this.assertTargetUnlocked(existing.targetRef, `markPublished("${existing.txId}")`);

    if (existing.status === 'published') {
      if (evidence === undefined && opts?.externalRef === undefined) {
        return cloneIntent(existing);
      }
    } else if (existing.status !== 'intent_saved' && existing.status !== 'publishing') {
      throw new OperationLogError(
        'INVALID_TRANSITION',
        `Cannot mark tx "${existing.txId}" published from status "${existing.status}"`,
      );
    }

    const cleanEvidence =
      evidence !== undefined ? normalizeRequiredText(evidence, 'evidence', 2048) : existing.evidence;
    const cleanExternalRef =
      opts?.externalRef !== undefined
        ? normalizeRequiredText(opts.externalRef, 'externalRef', 512)
        : existing.externalRef;

    const updated: OperationIntentRecord = {
      ...cloneIntent(existing),
      status: 'published',
      ...(cleanEvidence !== undefined ? { evidence: cleanEvidence } : {}),
      ...(cleanExternalRef !== undefined ? { externalRef: cleanExternalRef } : {}),
      updatedAt: this.now(),
    };

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    nextIntents.set(existing.txId, updated);
    this.commitCandidateState(nextIntents, [...this.order], new Map(this.lockedTargets), {
      action: 'mark_published',
      txId: existing.txId,
      targetRef: existing.targetRef,
    });
    return cloneIntent(updated);
  }

  markViewBackfilled(
    txId: string,
    view: OperationViewBackfillTarget,
    evidence?: string,
  ): OperationIntentRecord {
    const existing = this.requireIntent(txId);
    if (typeof view !== 'string' || !VALID_VIEWS.has(view)) {
      throw new OperationLogError('INVALID_INTENT', `Invalid backfill view: ${String(view)}`);
    }
    if (
      existing.status === 'cancelled' ||
      existing.status === 'failed' ||
      existing.status === 'indeterminate_locked'
    ) {
      throw new OperationLogError(
        'INVALID_TRANSITION',
        `Cannot backfill view "${view}" for tx "${existing.txId}" in status "${existing.status}"`,
      );
    }

    const alreadyRecorded = existing.backfilledViews.includes(view);
    const cleanEvidence =
      evidence !== undefined ? normalizeRequiredText(evidence, 'evidence', 2048) : undefined;
    if (alreadyRecorded && (cleanEvidence === undefined || cleanEvidence === existing.evidence)) {
      return cloneIntent(existing);
    }

    const nextBackfilled = alreadyRecorded
      ? [...existing.backfilledViews]
      : [...existing.backfilledViews, view];

    const updated: OperationIntentRecord = {
      ...cloneIntent(existing),
      backfilledViews: nextBackfilled,
      ...(cleanEvidence !== undefined ? { evidence: cleanEvidence } : {}),
      updatedAt: this.now(),
    };

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    nextIntents.set(existing.txId, updated);
    this.commitCandidateState(nextIntents, [...this.order], new Map(this.lockedTargets), {
      action: 'mark_view_backfilled',
      txId: existing.txId,
      targetRef: existing.targetRef,
    });
    return cloneIntent(updated);
  }

  markReconciled(txId: string, evidence?: string): OperationIntentRecord {
    const existing = this.requireIntent(txId);
    if (existing.status === 'reconciled') {
      const cleanEvidence =
        evidence !== undefined ? normalizeRequiredText(evidence, 'evidence', 2048) : undefined;
      if (cleanEvidence === undefined || cleanEvidence === existing.evidence) {
        return cloneIntent(existing);
      }
    } else if (!UNSETTLED_STATUSES.has(existing.status)) {
      throw new OperationLogError(
        'INVALID_TRANSITION',
        `Cannot mark tx "${existing.txId}" reconciled from status "${existing.status}"`,
      );
    }

    const cleanEvidence =
      evidence !== undefined ? normalizeRequiredText(evidence, 'evidence', 2048) : existing.evidence;
    const updated: OperationIntentRecord = {
      ...cloneIntent(existing),
      status: 'reconciled',
      ...(cleanEvidence !== undefined ? { evidence: cleanEvidence } : {}),
      updatedAt: this.now(),
    };

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    nextIntents.set(existing.txId, updated);
    this.commitCandidateState(nextIntents, [...this.order], new Map(this.lockedTargets), {
      action: 'mark_reconciled',
      txId: existing.txId,
      targetRef: existing.targetRef,
    });
    return cloneIntent(updated);
  }

  markCancelled(txId: string, reason: string): OperationIntentRecord {
    const existing = this.requireIntent(txId);
    const cleanReason = normalizeRequiredText(reason, 'reason', 2048);

    if (existing.status === 'cancelled') {
      if (existing.errorReason === cleanReason) {
        return cloneIntent(existing);
      }
    } else if (!UNSETTLED_STATUSES.has(existing.status)) {
      throw new OperationLogError(
        'INVALID_TRANSITION',
        `Cannot mark tx "${existing.txId}" cancelled from status "${existing.status}"`,
      );
    }

    const updated: OperationIntentRecord = {
      ...cloneIntent(existing),
      status: 'cancelled',
      errorReason: cleanReason,
      updatedAt: this.now(),
    };

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    nextIntents.set(existing.txId, updated);
    this.commitCandidateState(nextIntents, [...this.order], new Map(this.lockedTargets), {
      action: 'mark_cancelled',
      txId: existing.txId,
      targetRef: existing.targetRef,
    });
    return cloneIntent(updated);
  }

  markFailed(txId: string, reason: string): OperationIntentRecord {
    const existing = this.requireIntent(txId);
    const cleanReason = normalizeRequiredText(reason, 'reason', 2048);

    if (existing.status === 'failed') {
      if (existing.errorReason === cleanReason) {
        return cloneIntent(existing);
      }
    } else if (!UNSETTLED_STATUSES.has(existing.status)) {
      throw new OperationLogError(
        'INVALID_TRANSITION',
        `Cannot mark tx "${existing.txId}" failed from status "${existing.status}"`,
      );
    }

    const updated: OperationIntentRecord = {
      ...cloneIntent(existing),
      status: 'failed',
      errorReason: cleanReason,
      updatedAt: this.now(),
    };

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    nextIntents.set(existing.txId, updated);
    this.commitCandidateState(nextIntents, [...this.order], new Map(this.lockedTargets), {
      action: 'mark_failed',
      txId: existing.txId,
      targetRef: existing.targetRef,
    });
    return cloneIntent(updated);
  }

  markIndeterminateLocked(
    txId: string,
    reason: string,
    opts?: { preservedCandidatePath?: string },
  ): OperationIntentRecord {
    const existing = this.requireIntent(txId);
    const cleanReason = normalizeRequiredText(reason, 'reason', 2048);
    const preservedCandidatePath =
      opts?.preservedCandidatePath !== undefined
        ? normalizeRequiredText(opts.preservedCandidatePath, 'preservedCandidatePath', 2048)
        : existing.candidatePath;

    if (
      existing.status === 'indeterminate_locked' &&
      this.lockedTargets.has(existing.targetRef) &&
      existing.errorReason === cleanReason &&
      existing.candidatePath === preservedCandidatePath
    ) {
      return cloneIntent(existing);
    }
    if (
      !UNSETTLED_STATUSES.has(existing.status) &&
      existing.status !== 'indeterminate_locked'
    ) {
      throw new OperationLogError(
        'INVALID_TRANSITION',
        `Cannot mark tx "${existing.txId}" indeterminate_locked from status "${existing.status}"`,
      );
    }

    const ts = this.now();
    const updated: OperationIntentRecord = {
      ...cloneIntent(existing),
      status: 'indeterminate_locked',
      errorReason: cleanReason,
      ...(preservedCandidatePath !== undefined ? { candidatePath: preservedCandidatePath } : {}),
      updatedAt: ts,
    };

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    nextIntents.set(existing.txId, updated);

    const nextLocks = new Map<string, TargetLockRecord>(this.lockedTargets);
    const existingLock = nextLocks.get(existing.targetRef);
    if (!existingLock || existingLock.lockedByTxId === existing.txId) {
      nextLocks.set(existing.targetRef, {
        targetRef: existing.targetRef,
        lockedByTxId: existing.txId,
        reason: cleanReason,
        ...(preservedCandidatePath !== undefined ? { preservedCandidatePath } : {}),
        lockedAt: ts,
      });
    } else if (!existingLock.preservedCandidatePath && preservedCandidatePath !== undefined) {
      nextLocks.set(existing.targetRef, {
        ...cloneTargetLock(existingLock),
        preservedCandidatePath,
      });
    }

    this.commitCandidateState(nextIntents, [...this.order], nextLocks, {
      action: 'mark_indeterminate_locked',
      txId: existing.txId,
      targetRef: existing.targetRef,
    });
    return cloneIntent(updated);
  }

  /**
   * Explicitly unlocks a previously `indeterminate_locked` target after a human has reviewed
   * both versions and resolved the discrepancy. Records `resolutionNote` durably.
   */
  unlockTargetAfterHumanResolution(
    targetRef: string,
    resolutionNote: string,
  ): UnlockTargetResult {
    const cleanTarget = normalizeRequiredText(targetRef, 'targetRef', 2048);
    const cleanNote = normalizeRequiredText(resolutionNote, 'resolutionNote', 2048);
    const ts = this.now();
    let matchedKey = cleanTarget;
    let previousLock = this.lockedTargets.get(cleanTarget);
    if (!previousLock) {
      const candNorm = normalizeFsLockPath(cleanTarget);
      if (candNorm) {
        for (const [key, lock] of this.lockedTargets.entries()) {
          if (normalizeFsLockPath(key) === candNorm) {
            matchedKey = key;
            previousLock = lock;
            break;
          }
        }
      }
    }
    if (!previousLock) {
      return {
        unlocked: false,
        targetRef: cleanTarget,
        resolvedAt: ts,
        resolutionNote: cleanNote,
      };
    }

    const nextIntents = new Map<string, OperationIntentRecord>(this.intents);
    const nextLocks = new Map<string, TargetLockRecord>(this.lockedTargets);
    nextLocks.delete(matchedKey);

    // Annotate locking intent(s) for audit trail while preserving historical `indeterminate_locked` status.
    for (const [id, rec] of nextIntents.entries()) {
      if (
        (rec.targetRef === matchedKey || rec.targetRef === cleanTarget) &&
        rec.status === 'indeterminate_locked'
      ) {
        const noteTag = `human_resolution: ${cleanNote}`;
        const combinedEvidence = rec.evidence ? `${rec.evidence}; ${noteTag}` : noteTag;
        nextIntents.set(id, {
          ...cloneIntent(rec),
          evidence: combinedEvidence.slice(0, 2048),
          updatedAt: ts,
        });
      }
    }

    this.commitCandidateState(nextIntents, [...this.order], nextLocks, {
      action: 'unlock_target',
      txId: previousLock.lockedByTxId,
      targetRef: matchedKey,
    });

    return {
      unlocked: true,
      targetRef: matchedKey,
      previousLock: cloneTargetLock(previousLock),
      resolvedAt: ts,
      resolutionNote: cleanNote,
    };
  }

  // -------------------------------------------------------------------------
  // Query Helpers
  // -------------------------------------------------------------------------

  isTargetLocked(targetRef: string): boolean {
    const clean = normalizeText(targetRef, 2048);
    if (!clean) return false;
    return this.findBlockingLock(clean) !== undefined;
  }

  getLockedTargets(): string[] {
    return Array.from(this.lockedTargets.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  getTargetLock(targetRef: string): TargetLockRecord | undefined {
    const clean = normalizeText(targetRef, 2048);
    if (!clean) return undefined;
    const found = this.findBlockingLock(clean);
    return found ? cloneTargetLock(found) : undefined;
  }

  listTargetLocks(): TargetLockRecord[] {
    return this.getLockedTargets()
      .map((targetRef) => this.lockedTargets.get(targetRef))
      .filter((lock): lock is TargetLockRecord => Boolean(lock))
      .map(cloneTargetLock);
  }

  getIntent(txId: string): OperationIntentRecord | undefined {
    const clean = normalizeText(txId, 128);
    if (!clean) return undefined;
    const found = this.intents.get(clean);
    return found ? cloneIntent(found) : undefined;
  }

  listIntents(filter?: ListOperationIntentsFilter): OperationIntentRecord[] {
    const statusSet =
      filter?.status === undefined
        ? null
        : Array.isArray(filter.status)
          ? new Set<OperationStatus>(filter.status)
          : new Set<OperationStatus>([filter.status as OperationStatus]);

    const orderedIds = filter?.order === 'desc' ? [...this.order].reverse() : this.order;
    const result: OperationIntentRecord[] = [];
    for (const id of orderedIds) {
      const rec = this.intents.get(id);
      if (!rec) continue;
      if (filter?.kind && rec.kind !== filter.kind) continue;
      if (statusSet && !statusSet.has(rec.status)) continue;
      if (filter?.targetRef && rec.targetRef !== filter.targetRef) continue;
      if (filter?.externalRef && rec.externalRef !== filter.externalRef) continue;
      if (filter?.unsettledOnly && !UNSETTLED_STATUSES.has(rec.status)) continue;
      result.push(cloneIntent(rec));
      if (filter?.limit !== undefined && filter.limit > 0 && result.length >= filter.limit) {
        break;
      }
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Guardrail 2: Startup Reconciliation (`reconcileOnStartup`)
  // -------------------------------------------------------------------------

  private evaluateVerification(
    intent: OperationIntentRecord,
    check: OperationVerificationCheck,
  ): {
    decision: 'not_executed' | 'executed' | 'indeterminate';
    reason: string;
    evidence?: string;
    preservedCandidatePath?: string;
  } {
    const preservedCandidatePath = check.preservedCandidatePath ?? intent.candidatePath;

    // Strict fail-closed path for outbound delivery_dispatch:
    // ONLY remote lookup may confirm existence or absence; incomplete logs NEVER trigger resend.
    if (intent.kind === 'delivery_dispatch') {
      if (check.remoteReceipt) {
        const receipt = check.remoteReceipt;
        const combinedEvidence = receipt.evidence ?? check.evidence;
        if (receipt.status === 'confirmed_exists') {
          if (check.effect === 'not_executed' || check.effect === 'indeterminate' || check.effect === 'concurrent_edit') {
            return {
              decision: 'indeterminate',
              reason:
                check.reason ??
                `Conflicting verification signals for delivery tx "${intent.txId}" (remote exists vs effect=${check.effect})`,
              evidence: combinedEvidence,
              preservedCandidatePath,
            };
          }
          return {
            decision: 'executed',
            reason:
              check.reason ??
              `Remote lookup confirmed outbound delivery already exists for tx "${intent.txId}" (no resend)`,
            evidence: combinedEvidence,
            preservedCandidatePath,
          };
        }
        if (receipt.status === 'confirmed_absent') {
          if (check.effect === 'executed' || check.effect === 'indeterminate' || check.effect === 'concurrent_edit') {
            return {
              decision: 'indeterminate',
              reason:
                check.reason ??
                `Conflicting verification signals for delivery tx "${intent.txId}" (remote absent vs effect=${check.effect})`,
              evidence: combinedEvidence,
              preservedCandidatePath,
            };
          }
          return {
            decision: 'not_executed',
            reason:
              check.reason ??
              `Remote lookup confirmed outbound delivery did not occur for tx "${intent.txId}"`,
            evidence: combinedEvidence,
            preservedCandidatePath,
          };
        }
        return {
          decision: 'indeterminate',
          reason:
            check.reason ??
            `Remote delivery outcome is unknown for tx "${intent.txId}"; locking without resending`,
          evidence: combinedEvidence,
          preservedCandidatePath,
        };
      }

      // No remoteReceipt object: fall back strictly to explicit check.effect
      if (check.effect === 'executed') {
        return {
          decision: 'executed',
          reason:
            check.reason ??
            `Delivery tx "${intent.txId}" verified as already delivered on remote (no resend)`,
          evidence: check.evidence,
          preservedCandidatePath,
        };
      }
      if (check.effect === 'not_executed' && intent.status !== 'published') {
        return {
          decision: 'not_executed',
          reason:
            check.reason ??
            `Delivery tx "${intent.txId}" proven not dispatched before interruption`,
          evidence: check.evidence,
          preservedCandidatePath,
        };
      }
      return {
        decision: 'indeterminate',
        reason:
          check.reason ??
          `Cannot conclusively verify remote delivery for tx "${intent.txId}"; locking target without resending`,
        evidence: check.evidence,
        preservedCandidatePath,
      };
    }

    // Local workspace / file operations (`host_edit_handback`, `field_cherrypick`, `candidate_publish`)
    if (check.effect === 'concurrent_edit') {
      return {
        decision: 'indeterminate',
        reason:
          check.reason ??
          `Detected concurrent human edit on "${intent.targetRef}" for tx "${intent.txId}"; preserving live file and candidate without rollback`,
        evidence: check.evidence,
        preservedCandidatePath,
      };
    }
    if (check.effect === 'indeterminate') {
      return {
        decision: 'indeterminate',
        reason:
          check.reason ??
          `Target state indeterminate for "${intent.targetRef}" (tx "${intent.txId}"); locking target`,
        evidence: check.evidence,
        preservedCandidatePath,
      };
    }

    if (check.observedTargetDigest !== undefined) {
      const observed = check.observedTargetDigest;
      const oldD = intent.oldValueDigest;
      const candD = intent.candidateValueDigest;

      // Target does not exist on disk
      if (observed === null) {
        if (oldD === undefined && intent.status !== 'published' && check.effect !== 'executed') {
          return {
            decision: 'not_executed',
            reason:
              check.reason ??
              `Target "${intent.targetRef}" was never created before interruption (tx "${intent.txId}")`,
            evidence: check.evidence,
            preservedCandidatePath,
          };
        }
        return {
          decision: 'indeterminate',
          reason:
            check.reason ??
            `Target "${intent.targetRef}" is unexpectedly missing on disk for tx "${intent.txId}"; locking target`,
          evidence: check.evidence,
          preservedCandidatePath,
        };
      }

      // Target matches candidate digest -> side effect executed
      if (candD !== undefined && observed === candD) {
        if (oldD !== undefined && oldD === candD && check.effect === 'not_executed') {
          return {
            decision: 'not_executed',
            reason:
              check.reason ??
              `No-op target digest matched oldValueDigest and verifier reported not_executed for tx "${intent.txId}"`,
            evidence: check.evidence,
            preservedCandidatePath,
          };
        }
        return {
          decision: 'executed',
          reason:
            check.reason ??
            `Target "${intent.targetRef}" matches candidateValueDigest for tx "${intent.txId}"`,
          evidence: check.evidence ?? `verified_target_digest=${observed}`,
          preservedCandidatePath,
        };
      }

      // Target still matches old digest -> side effect did NOT happen (unless already marked published!)
      if (oldD !== undefined && observed === oldD) {
        if (intent.status === 'published') {
          return {
            decision: 'indeterminate',
            reason:
              check.reason ??
              `Tx "${intent.txId}" was marked published, but live "${intent.targetRef}" reverted to oldValueDigest; refusing blind backfill or rollback`,
            evidence: check.evidence ?? `observed_target_digest=${observed}`,
            preservedCandidatePath,
          };
        }
        if (check.effect === 'executed') {
          return {
            decision: 'indeterminate',
            reason:
              check.reason ??
              `Conflicting signals for tx "${intent.txId}": observedTargetDigest matches oldValueDigest while effect=executed`,
            evidence: check.evidence ?? `observed_target_digest=${observed}`,
            preservedCandidatePath,
          };
        }
        return {
          decision: 'not_executed',
          reason:
            check.reason ??
            `Target "${intent.targetRef}" still matches oldValueDigest; side effect did not occur for tx "${intent.txId}"`,
          evidence: check.evidence ?? `verified_old_digest=${observed}`,
          preservedCandidatePath,
        };
      }

      // Observed digest matches NEITHER oldValueDigest NOR candidateValueDigest -> concurrent human edit!
      return {
        decision: 'indeterminate',
        reason:
          check.reason ??
          `Concurrent human edit detected on "${intent.targetRef}" (digest ${observed} matches neither old nor candidate); locking target without rollback`,
        evidence: check.evidence ?? `observed_concurrent_digest=${observed}`,
        preservedCandidatePath,
      };
    }

    // No observedTargetDigest provided -> rely on explicit verifier effect
    if (check.effect === 'executed') {
      return {
        decision: 'executed',
        reason:
          check.reason ??
          `Verifier confirmed side effect executed for tx "${intent.txId}"`,
        evidence: check.evidence,
        preservedCandidatePath,
      };
    }
    if (check.effect === 'not_executed') {
      if (intent.status === 'published') {
        return {
          decision: 'indeterminate',
          reason:
            check.reason ??
            `Tx "${intent.txId}" was already marked published but verifier reported not_executed; locking fail-closed`,
          evidence: check.evidence,
          preservedCandidatePath,
        };
      }
      return {
        decision: 'not_executed',
        reason:
          check.reason ??
          `Verifier confirmed side effect did not execute for tx "${intent.txId}"`,
        evidence: check.evidence,
        preservedCandidatePath,
      };
    }

    return {
      decision: 'indeterminate',
      reason:
        check.reason ??
        `Insufficient verification evidence for tx "${intent.txId}"; locking target fail-closed`,
      evidence: check.evidence,
      preservedCandidatePath,
    };
  }

  /**
   * Guardrail 2: Reconcile all unsettled intents (`intent_saved` | `publishing` | `published`)
   * before re-opening writes.
   *
   * Strictly idempotent across repeated restarts: settled intents are never re-verified,
   * never re-backfilled, and trigger zero disk writes on subsequent restarts.
   */
  async reconcileOnStartup(
    verifier: OperationStartupVerifier,
  ): Promise<OperationReconcileReport> {
    if (!verifier || typeof verifier.verifyIntent !== 'function') {
      throw new OperationLogError(
        'INVALID_INTENT',
        'reconcileOnStartup requires a verifier implementing verifyIntent(intent)',
      );
    }
    if (this.reconciling) {
      throw new OperationLogError(
        'INVALID_TRANSITION',
        'reconcileOnStartup is already running on this DurableOperationLog instance',
      );
    }

    this.reconciling = true;
    try {
      const entries: OperationReconcileEntry[] = [];
      const snapshotOrder = [...this.order];

      for (const txId of snapshotOrder) {
        const current = this.intents.get(txId);
        if (!current) continue;

        // Settled intents: never re-run verifier or backfill; zero disk writes.
        if (!UNSETTLED_STATUSES.has(current.status)) {
          const activeLock = this.lockedTargets.get(current.targetRef);
          const preservedPath =
            current.status === 'indeterminate_locked'
              ? activeLock?.preservedCandidatePath ?? current.candidatePath
              : undefined;
          entries.push({
            txId: current.txId,
            targetRef: current.targetRef,
            outcome: 'already_settled',
            reason: `Already settled with status "${current.status}"`,
            ...(preservedPath !== undefined ? { preservedCandidatePath: preservedPath } : {}),
          });
          continue;
        }

        // If targetRef (or an overlapping parent dir / child file) is already locked, fail closed without mutating views.
        const blockingLock = this.findBlockingLock(current.targetRef);
        if (blockingLock) {
          const reason = `Target "${current.targetRef}" is already indeterminate_locked by tx "${blockingLock.lockedByTxId}" on "${blockingLock.targetRef}"`;
          this.markIndeterminateLocked(current.txId, reason, {
            preservedCandidatePath: current.candidatePath ?? blockingLock.preservedCandidatePath,
          });
          entries.push({
            txId: current.txId,
            targetRef: current.targetRef,
            outcome: 'indeterminate_locked',
            reason,
            ...(current.candidatePath ?? blockingLock.preservedCandidatePath
              ? {
                  preservedCandidatePath:
                    current.candidatePath ?? blockingLock.preservedCandidatePath,
                }
              : {}),
          });
          continue;
        }

        // Inspect live target / remote receipt (fail-closed on verifier exceptions)
        let check: OperationVerificationCheck;
        try {
          check = await verifier.verifyIntent(cloneIntent(current));
        } catch (err) {
          const reason = `Startup verification error (fail-closed, no rollback/resend): ${err instanceof Error ? err.message : String(err)}`;
          this.markIndeterminateLocked(current.txId, reason, {
            preservedCandidatePath: current.candidatePath,
          });
          entries.push({
            txId: current.txId,
            targetRef: current.targetRef,
            outcome: 'indeterminate_locked',
            reason,
            ...(current.candidatePath !== undefined
              ? { preservedCandidatePath: current.candidatePath }
              : {}),
          });
          continue;
        }

        const evaluated = this.evaluateVerification(current, check ?? {});

        if (evaluated.decision === 'not_executed') {
          this.markCancelled(current.txId, evaluated.reason);
          entries.push({
            txId: current.txId,
            targetRef: current.targetRef,
            outcome: 'cancelled_not_executed',
            reason: evaluated.reason,
          });
          continue;
        }

        if (evaluated.decision === 'indeterminate') {
          this.markIndeterminateLocked(current.txId, evaluated.reason, {
            preservedCandidatePath: evaluated.preservedCandidatePath,
          });
          entries.push({
            txId: current.txId,
            targetRef: current.targetRef,
            outcome: 'indeterminate_locked',
            reason: evaluated.reason,
            ...(evaluated.preservedCandidatePath !== undefined
              ? { preservedCandidatePath: evaluated.preservedCandidatePath }
              : {}),
          });
          continue;
        }

        // Proven executed: ensure status reflects publication, idempotently backfill missing views, then reconcile.
        let latest = this.intents.get(current.txId)!;
        if (latest.status !== 'published') {
          latest = this.markPublished(current.txId, evaluated.evidence);
        }

        const alreadyPresent = new Set<OperationViewBackfillTarget>(
          normalizeViews(check.alreadyBackfilledViews, 'alreadyBackfilledViews'),
        );

        // Record views already verified present in backing stores without invoking backfillView again.
        for (const view of latest.viewsToBackfill) {
          if (alreadyPresent.has(view) && !latest.backfilledViews.includes(view)) {
            latest = this.markViewBackfilled(current.txId, view);
          }
        }

        const missingViews = latest.viewsToBackfill.filter(
          (view) => !latest.backfilledViews.includes(view),
        );

        if (missingViews.length > 0 && !verifier.backfillView) {
          const reason = `Side effect executed for tx "${current.txId}", but no backfillView handler was provided for missing views: ${missingViews.join(', ')}`;
          this.markIndeterminateLocked(current.txId, reason, {
            preservedCandidatePath: evaluated.preservedCandidatePath,
          });
          entries.push({
            txId: current.txId,
            targetRef: current.targetRef,
            outcome: 'indeterminate_locked',
            reason,
            ...(evaluated.preservedCandidatePath !== undefined
              ? { preservedCandidatePath: evaluated.preservedCandidatePath }
              : {}),
          });
          continue;
        }

        const newlyBackfilled: OperationViewBackfillTarget[] = [];
        for (const view of missingViews) {
          const bfRes = await verifier.backfillView!(cloneIntent(latest), view);
          latest = this.markViewBackfilled(
            current.txId,
            view,
            bfRes && typeof bfRes === 'object' ? bfRes.evidence : undefined,
          );
          newlyBackfilled.push(view);
        }

        this.markReconciled(current.txId, evaluated.evidence);
        entries.push({
          txId: current.txId,
          targetRef: current.targetRef,
          outcome: 'reconciled_backfilled',
          reason: evaluated.reason,
          backfilledViews: newlyBackfilled,
        });
      }

      const lockedTargets = this.getLockedTargets();
      return {
        checkedAt: this.now(),
        entries,
        lockedTargets,
        requiresHumanReview: lockedTargets.length > 0,
      };
    } finally {
      this.reconciling = false;
    }
  }
}
