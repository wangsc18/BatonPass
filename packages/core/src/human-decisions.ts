/**
 * Stage 6B · First-Class Provenance-Tracked Human Decision Store (`HumanDecisionStore`).
 *
 * Security & durability invariants:
 * - Single-writer atomic `0o600` persistence (`O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmod(0o600)` +
 *   `fsync` + `rename` inside a verified `0o700` private directory; default `~/.batonpass/human-decisions.json`).
 * - Copy-on-Write persist-first: candidate state is written & fsync'd to disk BEFORE updating
 *   in-memory Maps — any I/O / symlink / size failure leaves in-memory state 100% untouched!
 * - Bounded store (`<= 2 MiB`, `<= 200` records); fail-closed on symlinks, broad permissions, or corrupt JSON.
 * - Strictly zero `hostPath` or secret leakage across every field.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  GroupedHumanDecisions,
  HumanDecisionProvenance,
  HumanDecisionRecord,
  HumanDecisionScope,
  HumanDecisionSource,
  HumanDecisionStatus,
} from '@batonpass/protocol';
import { writeAllFdSync } from './fast-fs-client.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';
import { sanitizeTrajectoryText } from './trajectory-store.js';

export const DEFAULT_HUMAN_DECISIONS_PATH = path.join(
  DEFAULT_USER_STATE_DIR,
  'human-decisions.json',
);
export const MAX_HUMAN_DECISIONS_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_HUMAN_DECISIONS = 200;

const VALID_SOURCES = new Set<HumanDecisionSource>([
  'human_ask',
  'human_pin',
  'human_edit',
  'human_cherrypick',
]);
const VALID_PROVENANCES = new Set<HumanDecisionProvenance>([
  'human_verified',
  'system_observed',
  'agent_reported',
]);
const VALID_SCOPES = new Set<HumanDecisionScope>([
  'this_task',
  'this_branch',
  'permanent_preference',
]);
const VALID_STATUSES = new Set<HumanDecisionStatus>([
  'confirmed',
  'observed',
  'received',
  'applied',
  'verified',
  'conflict',
  'retracted',
]);

const VERIFIED_ACTIVE_STATUSES = new Set<HumanDecisionStatus>([
  'confirmed',
  'received',
  'applied',
  'verified',
]);

interface PersistedHumanDecisionsFile {
  version: 1;
  decisions: HumanDecisionRecord[];
}

export type HumanDecisionErrorCode =
  | 'INVALID_STORE'
  | 'INVALID_DECISION'
  | 'INVALID_TRANSITION'
  | 'DECISION_NOT_FOUND'
  | 'CAPACITY_EXCEEDED';

export class HumanDecisionError extends Error {
  readonly code: HumanDecisionErrorCode;

  constructor(code: HumanDecisionErrorCode, message: string) {
    super(message);
    this.name = 'HumanDecisionError';
    this.code = code;
  }
}

export interface HumanDecisionStoreOptions {
  /** Override persistent `0o600` store path (injectable for headless unit tests). */
  storePath?: string;
  /** Max stored decisions (`default 200`, capped at `200`). */
  maxDecisions?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface RecordHumanDecisionInput {
  decisionId?: string;
  source: HumanDecisionSource;
  provenance?: HumanDecisionProvenance;
  summary: string;
  targetObject?: string;
  objectId?: string;
  value?: string;
  taskId?: string;
  branchId: string;
  anchorNodeId?: string | null;
  workspaceRevision?: number;
  scope?: HumanDecisionScope;
  status?: HumanDecisionStatus;
  reason?: string;
  evidence?: string;
  expiresAt?: number;
  supersededBy?: string;
}

export interface ListHumanDecisionsFilter {
  branchId?: string;
  taskId?: string;
  objectId?: string;
  status?: HumanDecisionStatus;
  provenance?: HumanDecisionProvenance;
  scope?: HumanDecisionScope;
  includeRetracted?: boolean;
  limit?: number;
}

export interface GetGroupedDecisionsOptions {
  branchId: string;
  taskId?: string;
  includePermanent?: boolean;
  now?: number;
  limit?: number;
}

/**
 * Sanitizes and validates a `HumanDecisionRecord` (reusable across `HumanDecisionStore` & `BatonRelayStore`).
 * Returns `null` if required fields (`decisionId`, `summary`, `branchId`) are missing or invalid.
 */
export function sanitizeHumanDecisionRecord(raw: unknown): HumanDecisionRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const decisionId = sanitizeTrajectoryText(r.decisionId, 96);
  const summary = sanitizeTrajectoryText(r.summary, 400);
  const branchId = sanitizeTrajectoryText(r.branchId, 96);
  if (!decisionId || !summary || !branchId) return null;

  const source: HumanDecisionSource = VALID_SOURCES.has(r.source as HumanDecisionSource)
    ? (r.source as HumanDecisionSource)
    : 'human_pin';
  const provenance: HumanDecisionProvenance = VALID_PROVENANCES.has(
    r.provenance as HumanDecisionProvenance,
  )
    ? (r.provenance as HumanDecisionProvenance)
    : source === 'human_edit'
      ? 'system_observed'
      : 'human_verified';
  const scope: HumanDecisionScope = VALID_SCOPES.has(r.scope as HumanDecisionScope)
    ? (r.scope as HumanDecisionScope)
    : 'this_branch';
  const status: HumanDecisionStatus = VALID_STATUSES.has(r.status as HumanDecisionStatus)
    ? (r.status as HumanDecisionStatus)
    : provenance === 'system_observed'
      ? 'observed'
      : 'confirmed';

  const targetObject = sanitizeTrajectoryText(r.targetObject, 160) || undefined;
  const objectId = sanitizeTrajectoryText(r.objectId, 160) || undefined;
  const value = sanitizeTrajectoryText(r.value, 300) || undefined;
  const taskId = sanitizeTrajectoryText(r.taskId, 96) || undefined;
  const reason = sanitizeTrajectoryText(r.reason, 400) || undefined;
  const evidence = sanitizeTrajectoryText(r.evidence, 400) || undefined;
  const supersededBy = sanitizeTrajectoryText(r.supersededBy, 96) || undefined;
  const anchorNodeId =
    r.anchorNodeId === null
      ? null
      : typeof r.anchorNodeId === 'string' && r.anchorNodeId.trim()
        ? sanitizeTrajectoryText(r.anchorNodeId, 96)
        : undefined;
  const workspaceRevision =
    typeof r.workspaceRevision === 'number' &&
    Number.isFinite(r.workspaceRevision) &&
    r.workspaceRevision >= 0
      ? Math.floor(r.workspaceRevision)
      : undefined;
  const expiresAt =
    typeof r.expiresAt === 'number' && Number.isFinite(r.expiresAt) && r.expiresAt > 0
      ? Math.floor(r.expiresAt)
      : undefined;

  const createdAt =
    typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) && r.createdAt > 0
      ? Math.floor(r.createdAt)
      : 0;
  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) && r.updatedAt > 0
      ? Math.floor(r.updatedAt)
      : createdAt;

  return {
    decisionId,
    source,
    provenance,
    summary,
    ...(targetObject ? { targetObject } : {}),
    ...(objectId ? { objectId } : {}),
    ...(value ? { value } : {}),
    ...(taskId ? { taskId } : {}),
    branchId,
    ...(anchorNodeId !== undefined ? { anchorNodeId } : {}),
    ...(workspaceRevision !== undefined ? { workspaceRevision } : {}),
    scope,
    status,
    ...(reason ? { reason } : {}),
    ...(evidence ? { evidence } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(supersededBy ? { supersededBy } : {}),
    createdAt,
    updatedAt,
  };
}

function cloneDecision(rec: HumanDecisionRecord): HumanDecisionRecord {
  return { ...rec };
}

function writeDecisionsAtomic0600(storePath: string, data: PersistedHumanDecisionsFile): void {
  const resolvedPath = path.resolve(storePath);
  const parentDir = ensurePrivateUserDir(path.dirname(resolvedPath));

  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new HumanDecisionError(
        'INVALID_STORE',
        `Refusing unsafe human-decisions store target (symlink or non-file): ${resolvedPath}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
  if (payload.length > MAX_HUMAN_DECISIONS_BYTES) {
    throw new HumanDecisionError(
      'CAPACITY_EXCEEDED',
      `Human decisions store serialized payload exceeds ${MAX_HUMAN_DECISIONS_BYTES} bytes`,
    );
  }

  const tmpPath = path.join(
    parentDir,
    `.human-decisions.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  const fd = fs.openSync(tmpPath, flags, 0o600);
  try {
    writeAllFdSync(fd, payload, payload.length);
    if (typeof process.getuid === 'function') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, resolvedPath);
}

function readDecisionsStrict0600(storePath: string): PersistedHumanDecisionsFile | null {
  const resolvedPath = path.resolve(storePath);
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
    throw new HumanDecisionError(
      'INVALID_STORE',
      `Refusing unsafe human-decisions store (symlink or non-file): ${resolvedPath}`,
    );
  }
  if (typeof process.getuid === 'function' && (lst.mode & 0o077) !== 0) {
    throw new HumanDecisionError(
      'INVALID_STORE',
      `Human decisions store has overly broad permissions (0${(lst.mode & 0o777).toString(8)}); expected 0600`,
    );
  }

  const fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_HUMAN_DECISIONS_BYTES) {
      throw new HumanDecisionError(
        'INVALID_STORE',
        `Human decisions store invalid or exceeds ${MAX_HUMAN_DECISIONS_BYTES} bytes`,
      );
    }
    const raw = fs.readFileSync(fd, 'utf8');
    let parsed: Partial<PersistedHumanDecisionsFile>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedHumanDecisionsFile>;
    } catch (parseErr) {
      throw new HumanDecisionError(
        'INVALID_STORE',
        `Corrupted human-decisions JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      );
    }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.decisions)) {
      throw new HumanDecisionError('INVALID_STORE', 'Human decisions store schema validation failed');
    }
    return parsed as PersistedHumanDecisionsFile;
  } finally {
    fs.closeSync(fd);
  }
}

export class HumanDecisionStore {
  private readonly storePath: string;
  private readonly maxDecisions: number;
  private readonly now: () => number;

  private readonly decisions = new Map<string, HumanDecisionRecord>();
  private readonly order: string[] = [];

  constructor(opts: HumanDecisionStoreOptions = {}) {
    this.storePath = path.resolve(opts.storePath ?? DEFAULT_HUMAN_DECISIONS_PATH);
    this.maxDecisions = Math.max(
      1,
      Math.min(MAX_HUMAN_DECISIONS, Math.floor(opts.maxDecisions ?? MAX_HUMAN_DECISIONS)),
    );
    this.now = opts.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const loaded = readDecisionsStrict0600(this.storePath);
    if (!loaded) return;
    for (const raw of loaded.decisions) {
      const clean = sanitizeHumanDecisionRecord(raw);
      if (!clean) continue;
      if (!this.decisions.has(clean.decisionId)) {
        this.order.push(clean.decisionId);
      }
      this.decisions.set(clean.decisionId, clean);
    }
  }

  /**
   * Copy-on-Write persist-first commit: writes & fsyncs the candidate snapshot to disk BEFORE
   * replacing in-memory state so any I/O failure leaves memory 100% unchanged!
   */
  private commitCandidateState(
    nextDecisions: Map<string, HumanDecisionRecord>,
    nextOrder: string[],
  ): void {
    const payload: PersistedHumanDecisionsFile = {
      version: 1,
      decisions: nextOrder
        .map((id) => nextDecisions.get(id))
        .filter((d): d is HumanDecisionRecord => Boolean(d))
        .map(cloneDecision),
    };
    writeDecisionsAtomic0600(this.storePath, payload);
    this.decisions.clear();
    for (const [k, v] of nextDecisions.entries()) {
      this.decisions.set(k, v);
    }
    this.order.length = 0;
    this.order.push(...nextOrder);
  }

  getStorePath(): string {
    return this.storePath;
  }

  getDecision(decisionId: string): HumanDecisionRecord | null {
    const found = this.decisions.get(decisionId);
    return found ? cloneDecision(found) : null;
  }

  recordDecision(input: RecordHumanDecisionInput): HumanDecisionRecord {
    const ts = this.now();
    const source: HumanDecisionSource = VALID_SOURCES.has(input.source) ? input.source : 'human_pin';
    const provenance: HumanDecisionProvenance =
      input.provenance && VALID_PROVENANCES.has(input.provenance)
        ? input.provenance
        : source === 'human_edit'
          ? 'system_observed'
          : 'human_verified';
    const cleanTaskId = sanitizeTrajectoryText(input.taskId, 96) || undefined;
    const scope: HumanDecisionScope =
      input.scope && VALID_SCOPES.has(input.scope)
        ? input.scope
        : cleanTaskId
          ? 'this_task'
          : 'this_branch';
    const status: HumanDecisionStatus =
      input.status && VALID_STATUSES.has(input.status)
        ? input.status
        : provenance === 'system_observed'
          ? 'observed'
          : 'confirmed';

    const decisionId =
      sanitizeTrajectoryText(input.decisionId, 96) ||
      `dec_${ts}_${crypto.randomBytes(4).toString('hex')}`;
    const clean = sanitizeHumanDecisionRecord({
      decisionId,
      source,
      provenance,
      summary: input.summary,
      targetObject: input.targetObject,
      objectId: input.objectId,
      value: input.value,
      taskId: cleanTaskId,
      branchId: input.branchId,
      anchorNodeId: input.anchorNodeId,
      workspaceRevision: input.workspaceRevision,
      scope,
      status,
      reason: input.reason,
      evidence: input.evidence,
      expiresAt: input.expiresAt,
      supersededBy: input.supersededBy,
      createdAt: ts,
      updatedAt: ts,
    });
    if (!clean) {
      throw new HumanDecisionError(
        'INVALID_DECISION',
        'Human decision requires non-empty summary and branchId',
      );
    }

    const nextDecisions = new Map<string, HumanDecisionRecord>(this.decisions);
    const nextOrder = [...this.order];
    const isUpdate = nextDecisions.has(clean.decisionId);
    if (!isUpdate) {
      while (nextOrder.length >= this.maxDecisions) {
        // Evict oldest retracted first, then oldest verified non-permanent, then oldest non-permanent, else oldest
        let evictIdx = nextOrder.findIndex((id) => nextDecisions.get(id)?.status === 'retracted');
        if (evictIdx === -1) {
          evictIdx = nextOrder.findIndex((id) => {
            const d = nextDecisions.get(id);
            return d && d.status === 'verified' && d.scope !== 'permanent_preference';
          });
        }
        if (evictIdx === -1) {
          evictIdx = nextOrder.findIndex(
            (id) => nextDecisions.get(id)?.scope !== 'permanent_preference',
          );
        }
        if (evictIdx === -1) {
          evictIdx = 0;
        }
        const [evictedId] = nextOrder.splice(evictIdx, 1);
        if (evictedId) nextDecisions.delete(evictedId);
      }
      nextOrder.push(clean.decisionId);
    }

    nextDecisions.set(clean.decisionId, clean);
    this.commitCandidateState(nextDecisions, nextOrder);
    return cloneDecision(clean);
  }

  private transitionStatus(
    decisionId: string,
    nextStatus: HumanDecisionStatus,
    evidence?: string,
  ): HumanDecisionRecord {
    const existing = this.decisions.get(decisionId);
    if (!existing) {
      throw new HumanDecisionError(
        'DECISION_NOT_FOUND',
        `Human decision "${decisionId}" not found`,
      );
    }
    if (existing.status === 'retracted' && nextStatus !== 'retracted') {
      throw new HumanDecisionError(
        'INVALID_TRANSITION',
        `Retracted human decision "${decisionId}" is terminal and cannot transition to "${nextStatus}"`,
      );
    }
    const cleanEvidence = sanitizeTrajectoryText(evidence, 400) || undefined;
    const updated: HumanDecisionRecord = {
      ...cloneDecision(existing),
      status: nextStatus,
      ...(cleanEvidence ? { evidence: cleanEvidence } : {}),
      updatedAt: this.now(),
    };

    const nextDecisions = new Map<string, HumanDecisionRecord>(this.decisions);
    nextDecisions.set(decisionId, updated);
    this.commitCandidateState(nextDecisions, [...this.order]);
    return cloneDecision(updated);
  }

  markReceived(decisionId: string, evidence?: string): HumanDecisionRecord {
    return this.transitionStatus(decisionId, 'received', evidence);
  }

  markApplied(decisionId: string, evidence?: string): HumanDecisionRecord {
    return this.transitionStatus(decisionId, 'applied', evidence);
  }

  markVerified(decisionId: string, evidence?: string): HumanDecisionRecord {
    return this.transitionStatus(decisionId, 'verified', evidence);
  }

  markConflict(decisionId: string, evidence?: string): HumanDecisionRecord {
    return this.transitionStatus(decisionId, 'conflict', evidence);
  }

  retractDecision(decisionId: string, evidence?: string): HumanDecisionRecord {
    return this.transitionStatus(decisionId, 'retracted', evidence);
  }

  /**
   * Marks an existing non-retracted decision as superseded by a newer `supersededByDecisionId`
   * (persists atomically via CoW; superseded records move out of `verifiedConfirmed` into `attentionRequired`).
   */
  markSuperseded(
    decisionId: string,
    supersededByDecisionId: string,
    evidence?: string,
  ): HumanDecisionRecord {
    const existing = this.decisions.get(decisionId);
    if (!existing) {
      throw new HumanDecisionError(
        'DECISION_NOT_FOUND',
        `Human decision "${decisionId}" not found`,
      );
    }
    if (existing.status === 'retracted') {
      throw new HumanDecisionError(
        'INVALID_TRANSITION',
        `Retracted human decision "${decisionId}" is terminal and cannot be superseded`,
      );
    }
    const cleanSupersededBy = sanitizeTrajectoryText(supersededByDecisionId, 96);
    if (!cleanSupersededBy) {
      throw new HumanDecisionError(
        'INVALID_DECISION',
        'supersededBy decisionId must be a non-empty string',
      );
    }
    const cleanEvidence = sanitizeTrajectoryText(evidence, 400) || undefined;
    const updated: HumanDecisionRecord = {
      ...cloneDecision(existing),
      supersededBy: cleanSupersededBy,
      ...(cleanEvidence ? { evidence: cleanEvidence } : {}),
      updatedAt: this.now(),
    };
    const nextDecisions = new Map<string, HumanDecisionRecord>(this.decisions);
    nextDecisions.set(decisionId, updated);
    this.commitCandidateState(nextDecisions, [...this.order]);
    return cloneDecision(updated);
  }

  listDecisions(filter?: ListHumanDecisionsFilter): HumanDecisionRecord[] {
    const includeRetracted = filter?.includeRetracted === true;
    const items: HumanDecisionRecord[] = [];
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const d = this.decisions.get(this.order[i]!);
      if (!d) continue;
      if (!includeRetracted && d.status === 'retracted' && filter?.status !== 'retracted') {
        continue;
      }
      if (filter?.branchId && d.branchId !== filter.branchId) continue;
      if (filter?.taskId && d.taskId !== filter.taskId) continue;
      if (filter?.objectId && d.objectId !== filter.objectId) continue;
      if (filter?.status && d.status !== filter.status) continue;
      if (filter?.provenance && d.provenance !== filter.provenance) continue;
      if (filter?.scope && d.scope !== filter.scope) continue;
      items.push(cloneDecision(d));
      if (filter?.limit && filter.limit > 0 && items.length >= filter.limit) break;
    }
    return items;
  }

  /**
   * Determines whether decision `d` applies to `{ branchId, taskId, includePermanent }`:
   * - `permanent_preference` applies globally when `includePermanent` is true.
   * - If caller provides `taskId` AND `d` has a `taskId`:
   *   - Mismatched `taskId` NEVER matches (isolates unrelated tasks even on the same branch).
   *   - Matching `taskId` matches across branches when `d.scope === 'this_task'`, or on same `branchId` when `this_branch`.
   * - Legacy records WITHOUT `d.taskId` strictly preserve their original `branchId` boundary
   *   and NEVER leak across branches or tasks.
   */
  private matchesScope(
    d: HumanDecisionRecord,
    branchId: string,
    taskId: string | undefined,
    includePermanent: boolean,
  ): boolean {
    if (includePermanent && d.scope === 'permanent_preference') {
      return true;
    }
    const cleanTaskId = taskId?.trim() || undefined;
    if (cleanTaskId) {
      if (d.taskId) {
        if (d.taskId !== cleanTaskId) return false;
        if (d.scope === 'this_branch') {
          return d.branchId === branchId;
        }
        return true;
      }
      // Legacy record without taskId strictly stays bound to its original branchId!
      return d.branchId === branchId;
    }
    return d.branchId === branchId;
  }

  /**
   * M0-3 grouped context query strictly separating:
   * - `verifiedConfirmed`: `provenance === 'human_verified'`, status in `confirmed|received|applied|verified`,
   *   not expired (`!expiresAt || expiresAt > now`), and not superseded (`!supersededBy`).
   * - `observedOnly`: `provenance === 'system_observed'` or `status === 'observed'`, not retracted/conflict/expired/superseded.
   * - `attentionRequired`: `status === 'conflict'`, expired (`expiresAt <= now`), superseded (`supersededBy`),
   *   or unverified `agent_reported` records.
   */
  getGroupedForContext(opts: GetGroupedDecisionsOptions): GroupedHumanDecisions {
    const includePermanent = opts.includePermanent !== false;
    const nowMs = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : this.now();
    const limit = typeof opts.limit === 'number' && opts.limit > 0 ? Math.floor(opts.limit) : undefined;

    const verifiedConfirmed: HumanDecisionRecord[] = [];
    const observedOnly: HumanDecisionRecord[] = [];
    const attentionRequired: HumanDecisionRecord[] = [];

    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const d = this.decisions.get(this.order[i]!);
      if (!d || d.status === 'retracted') continue;
      if (!this.matchesScope(d, opts.branchId, opts.taskId, includePermanent)) continue;

      const isExpired = typeof d.expiresAt === 'number' && d.expiresAt <= nowMs;
      const isSuperseded = Boolean(d.supersededBy);
      const isConflict = d.status === 'conflict';

      if (isConflict || isExpired || isSuperseded) {
        if (!limit || attentionRequired.length < limit) {
          attentionRequired.push(cloneDecision(d));
        }
        continue;
      }

      if (d.provenance === 'human_verified' && VERIFIED_ACTIVE_STATUSES.has(d.status)) {
        if (!limit || verifiedConfirmed.length < limit) {
          verifiedConfirmed.push(cloneDecision(d));
        }
        continue;
      }

      if (d.provenance === 'system_observed' || d.status === 'observed') {
        if (!limit || observedOnly.length < limit) {
          observedOnly.push(cloneDecision(d));
        }
        continue;
      }

      // Unverified agent_reported or unrecognized provenance never upgrades into verifiedConfirmed
      if (!limit || attentionRequired.length < limit) {
        attentionRequired.push(cloneDecision(d));
      }
    }

    return {
      verifiedConfirmed,
      observedOnly,
      attentionRequired,
    };
  }

  /**
   * Returns non-retracted decisions active for `branchId` (and optional cross-branch `taskId`),
   * plus (by default) global `'permanent_preference'` decisions, sorted newest-first.
   * Pass `verifiedOnly: true` to return strictly `verifiedConfirmed` decisions only.
   */
  getActiveForBranch(
    branchId: string,
    opts?: {
      taskId?: string;
      verifiedOnly?: boolean;
      includePermanent?: boolean;
      now?: number;
      limit?: number;
    },
  ): HumanDecisionRecord[] {
    if (opts?.verifiedOnly === true) {
      return this.getGroupedForContext({
        branchId,
        taskId: opts.taskId,
        includePermanent: opts.includePermanent,
        now: opts.now,
        limit: opts.limit,
      }).verifiedConfirmed;
    }
    const includePermanent = opts?.includePermanent !== false;
    const items: HumanDecisionRecord[] = [];
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const d = this.decisions.get(this.order[i]!);
      if (!d || d.status === 'retracted') continue;
      if (!this.matchesScope(d, branchId, opts?.taskId, includePermanent)) continue;
      items.push(cloneDecision(d));
      if (opts?.limit && opts.limit > 0 && items.length >= opts.limit) break;
    }
    return items;
  }
}
