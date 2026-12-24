/**
 * M1: Host-Private Editable Copy Collaboration & Product-Generated Handoff Manifest
 * (`HARNESS_OF_HARNESSES_LANDING_FINAL.md` §四 M1, `HARNESS_OF_HARNESSES_LANDING_REVIEW.md` §3, §4.1, §6.2).
 *
 * Security & durability invariants:
 * - Private editable copies live strictly under an app-private persistent `0o700` directory
 *   (default `~/.batonpass/host-copies/`). `~/Library/Caches` and any `Library/Caches` path are
 *   strictly rejected fail-closed so unsealed human edits are never stored in purgeable caches.
 * - Registry persisted atomically (`0o600`, `O_CREAT | O_EXCL | O_NOFOLLOW`, `fchmod`, `fsync`,
 *   `rename`, parent dir `fsync`) with Copy-on-Write persist-first semantics.
 * - Handback commits MUST pass through `DurableOperationLog` (intent before side effect ->
 *   pre-publish recheck of live shared file digest + grant generation -> atomic write-back ->
 *   read-back verification -> explicit human_verified decision payload -> view backfill).
 * - Concurrent edits to the shared source file NEVER silently overwrite: session transitions to
 *   `conflict_locked` and preserves both versions for human review.
 * - Handoff manifests honestly mark `harnessIdentityStatus: 'unverified'`, distinguish
 *   `allowed / delivered / not_delivered / unknown`, and strictly separate `verifiedDecisions`,
 *   `observedEdits`, `attentionItems`, and `gaps`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  GroupedHumanDecisions,
  HandoffItemDeliveryState,
  HandoffManifestItem,
  HandoffManifestRecord,
  HostCopyFieldDiff,
  HostCopySessionRecord,
  HostCopySessionStatus,
  HumanDecisionRecord,
  OperationIntentRecord,
  OperationKind,
  OperationSelectedObjectRef,
  OperationViewBackfillTarget,
  SpreadsheetHazardCode,
  SpreadsheetParseResult,
  SpreadsheetRow,
  TemplateColumnMapping,
} from '@batonpass/protocol';
import { writeAllFdSync } from './fast-fs-client.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';
import { parseTemplateWorkbook } from './spreadsheet-template.js';
import { sanitizeTrajectoryText } from './trajectory-store.js';

export const DEFAULT_HOST_COPY_SPREADSHEET_ADAPTER: HostCopySpreadsheetAdapter = {
  parseWorkbook: (filePath, opts) => parseTemplateWorkbook(filePath, opts),
};

export const DEFAULT_HOST_COPIES_DIR = path.join(DEFAULT_USER_STATE_DIR, 'host-copies');
export const DEFAULT_HOST_COPY_SCOPE_SUMMARY = '仅这次拜访';
export const UNPARSED_FILE_CHANGE_SUMMARY = '看见文件变化，未找到表格记录';
export const MAX_HOST_COPY_REGISTRY_BYTES = 4 * 1024 * 1024; // 4 MiB

const VALID_HANDOFF_STATES = new Set<HandoffItemDeliveryState>([
  'allowed',
  'delivered',
  'not_delivered',
  'unknown',
]);

const ACTIVE_CONFIRMED_DECISION_STATUSES = new Set([
  'confirmed',
  'received',
  'applied',
  'verified',
]);

export type HostCopySessionErrorCode =
  | 'UNSAFE_STORAGE_PATH'
  | 'INVALID_SOURCE_FILE'
  | 'INVALID_STORE'
  | 'SESSION_NOT_FOUND'
  | 'INVALID_STATE'
  | 'TARGET_LOCKED'
  | 'GRANT_INVALID'
  | 'READBACK_VERIFICATION_FAILED'
  | 'CAPACITY_EXCEEDED';

export class HostCopySessionError extends Error {
  readonly code: HostCopySessionErrorCode;

  constructor(code: HostCopySessionErrorCode, message: string) {
    super(message);
    this.name = 'HostCopySessionError';
    this.code = code;
  }
}

/** Structural port compatible with `spreadsheet-template.ts` (`parseTemplateWorkbook`). */
export interface HostCopySpreadsheetAdapter {
  parseWorkbook(
    filePath: string,
    opts?: { mapping?: TemplateColumnMapping; strictMapping?: boolean },
  ): SpreadsheetParseResult;
}

/** Structural port compatible with `DurableOperationLog` (`operation-log.ts`). */
export interface HostOperationLogIntentInput {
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
  viewsToBackfill: OperationViewBackfillTarget[];
  externalRef?: string;
  evidence?: string;
}

export interface HostOperationLogPort {
  recordIntent(input: HostOperationLogIntentInput): OperationIntentRecord;
  markPublishing(txId: string): OperationIntentRecord;
  markPublished(txId: string, evidence?: string): OperationIntentRecord;
  markViewBackfilled(txId: string, view: OperationViewBackfillTarget): OperationIntentRecord;
  markReconciled(txId: string, evidence?: string): OperationIntentRecord;
  markCancelled(txId: string, reason: string): OperationIntentRecord;
  markFailed(txId: string, reason: string): OperationIntentRecord;
  markIndeterminateLocked(txId: string, reason: string): OperationIntentRecord;
  isTargetLocked(targetRef: string): boolean;
  getIntent(txId: string): OperationIntentRecord | null | undefined;
}

export interface HostCopySessionManagerOptions {
  /** Persistent private directory for editable copies (default `~/.batonpass/host-copies`). NEVER `~/Library/Caches`. */
  baseDir?: string;
  /** Registry JSON file path (`0o600`). Defaults to `<baseDir>/sessions.json`. */
  storePath?: string;
  /**
   * Optional spreadsheet template adapter for field-level diffing and read-back verification.
   * Defaults to `DEFAULT_HOST_COPY_SPREADSHEET_ADAPTER` (`parseTemplateWorkbook`); pass `null`
   * to disable workbook parsing explicitly.
   */
  spreadsheetAdapter?: HostCopySpreadsheetAdapter | null;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface CreateEditableCopyInput {
  sessionId?: string;
  taskId?: string;
  branchId: string;
  sourceFilePath: string;
  /** Human-facing target label, e.g. `"第一站"`. Defaults to file basename without extension. */
  targetLabel?: string;
  /** Scope shown before handback. Defaults to `"仅这次拜访"`. */
  scopeSummary?: string;
  templateId?: string;
}

export interface DemoTrialCopyResult {
  session: HostCopySessionRecord;
  demoTrialCopyPath: string;
  scopeSummary: string;
  /** Explicitly never auto-broadens scope to permanent preference. */
  autoPromoted: false;
}

export interface PreviewHandbackDiffOptions {
  mapping?: TemplateColumnMapping;
  strictMapping?: boolean;
  spreadsheetAdapter?: HostCopySpreadsheetAdapter;
}

export interface HostCopyHandbackPreview {
  sessionId: string;
  hasChanges: boolean;
  parseStatus: 'ok' | 'unchanged' | 'non_table_change' | 'unparsed_file_change';
  humanSummary: string;
  scopeSummary: string;
  diffs: HostCopyFieldDiff[];
  baselineDigest: string;
  privateCopyDigest: string;
  currentSourceDigest: string | null;
  sharedSourceChanged: boolean;
  hazards?: SpreadsheetHazardCode[];
  hazardDetails?: string[];
}

export interface HandbackDecisionPayload {
  decisionId: string;
  source: 'human_edit';
  provenance: 'human_verified';
  status: 'confirmed';
  scope: 'this_task';
  branchId: string;
  taskId?: string;
  objectId: string;
  targetObject?: string;
  value?: string;
  summary: string;
  reason: string;
  workspaceRevision?: number;
  evidence: string;
}

export type HandbackCrashStage =
  | 'after_intent_saved'
  | 'after_publish_before_decision'
  | 'after_decision_before_reconcile';

export type GrantValidityCheckResult = boolean | { valid: boolean; reason?: string };

export interface CommitHandbackOptions {
  txId?: string;
  operationLog: HostOperationLogPort;
  mapping?: TemplateColumnMapping;
  strictMapping?: boolean;
  spreadsheetAdapter?: HostCopySpreadsheetAdapter;
  expectedGrantGeneration?: number;
  expectedWorkspaceRevision?: number;
  /** Optional grant validity check run before intent & again immediately before publish. */
  verifyGrantValid?: (expectedGrantGeneration?: number) => GrantValidityCheckResult;
  /** Optional human reason stored in decision payload; defaults cleanly without forcing user input. */
  reason?: string;
  /** Optional override for decision summary. */
  decisionSummary?: string;
  /** Optional callback that persists the confirmed decision into `HumanDecisionStore` (fail-closed on throw). */
  recordHumanDecision?: (payload: HandbackDecisionPayload) => { decisionId: string };
  /**
   * When true and `recordHumanDecision` is omitted, leaves `'human_decisions'` un-backfilled so the
   * caller can persist `decisionPayload` and call `operationLog.markViewBackfilled` + `markReconciled`.
   */
  deferDecisionBackfill?: boolean;
  /** Only set after human explicitly inspects a `conflict_locked` session and chooses overwrite. */
  forceOverwriteAfterConflictReview?: boolean;
  /** Deterministic hook invoked right before final pre-publish recheck (for concurrent-edit tests). */
  beforePrePublishRecheck?: () => void;
  /** Deterministic crash-injection hook for verifying DurableOperationLog recovery. */
  crashHook?: (stage: HandbackCrashStage) => void;
}

export interface CommitHandbackCommittedResult {
  status: 'committed';
  txId: string;
  session: HostCopySessionRecord;
  diffs: HostCopyFieldDiff[];
  humanSummary: string;
  mergedDigest: string;
  readbackVerified: true;
  decisionPayload: HandbackDecisionPayload;
}

export interface CommitHandbackConflictResult {
  status: 'conflict_locked';
  session: HostCopySessionRecord;
  baselineDigest: string;
  currentSourceDigest: string;
  privateCopyDigest: string;
  sharedFilePath: string;
  privateCopyPath: string;
  conflictSharedSnapshotPath: string;
  message: string;
}

export interface CommitHandbackNoOpResult {
  status: 'no_op';
  session: HostCopySessionRecord;
  diffs: HostCopyFieldDiff[];
  humanSummary: string;
}

export type CommitHandbackResult =
  | CommitHandbackCommittedResult
  | CommitHandbackConflictResult
  | CommitHandbackNoOpResult;

export interface BuildHandoffManifestInput {
  manifestId?: string;
  taskId?: string;
  batonId?: string;
  branchId: string;
  fromHarness: string;
  toHarness?: string;
  items: HandoffManifestItem[];
  /** Optional raw decisions (strictly classified into verified / observed / attention). */
  decisions?: HumanDecisionRecord[];
  /** Optional pre-grouped decisions from `HumanDecisionStore.getGroupedForContext`. */
  groupedDecisions?: GroupedHumanDecisions;
  /** Optional additional verified decision summaries (only verified human decisions). */
  verifiedDecisions?: string[];
  /** Optional additional system-observed edit summaries. */
  observedEdits?: string[];
  /** Optional additional attention items (conflicts, expirations, failed writes). */
  attentionItems?: string[];
  /** Optional additional explicit gaps surfaced before incoming harness relies on materials. */
  gaps?: string[];
  /** Optional host-copy sessions to inspect for uncommitted or conflict-locked gaps. */
  hostCopySessions?: HostCopySessionRecord[];
  /** Injectable timestamp for deterministic tests & expiry checks. */
  now?: number;
}

interface PersistedHostCopySessionEntry {
  record: HostCopySessionRecord;
  baselineSnapshotPath: string;
}

interface PersistedHostCopyRegistryFile {
  version: 1;
  sessions: PersistedHostCopySessionEntry[];
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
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

/**
 * Rejects any path inside macOS `~/Library/Caches` or `/Library/Caches` so unsealed human edits
 * never reside in OS-purgeable cache directories (Codex §1 P1, M1).
 */
export function assertPersistentNonCachePath(targetPath: string, label: string): string {
  const resolved = path.resolve(targetPath);
  const homeCaches = path.resolve(os.homedir(), 'Library', 'Caches');
  const candidates = [resolved];

  // Also resolve the deepest existing ancestor to catch symlinks pointing into Caches.
  let probe = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      candidates.push(real);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  for (const candidate of candidates) {
    const normalized = candidate.replace(/\\/g, '/');
    const normalizedHomeCaches = homeCaches.replace(/\\/g, '/');
    if (
      normalized.toLowerCase() === normalizedHomeCaches.toLowerCase() ||
      normalized.toLowerCase().startsWith(`${normalizedHomeCaches.toLowerCase()}/`) ||
      /(^|\/)library\/caches(\/|$)/i.test(normalized)
    ) {
      throw new HostCopySessionError(
        'UNSAFE_STORAGE_PATH',
        `Refusing ${label} inside Library/Caches ("${resolved}"); use an app-private persistent directory such as ~/.batonpass/host-copies`,
      );
    }
  }
  return resolved;
}

function assertRegularNonSymlinkFile(filePath: string, label: string): fs.Stats {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    throw new HostCopySessionError(
      'INVALID_SOURCE_FILE',
      `${label} is not accessible at "${filePath}": ${(err as Error).message}`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new HostCopySessionError(
      'INVALID_SOURCE_FILE',
      `Refusing ${label} that is a symlink or non-regular file: "${filePath}"`,
    );
  }
  return st;
}

function writeFileAtomicSync(
  targetPath: string,
  payload: Buffer,
  opts: { mode: number; privateDirCheck: boolean },
): void {
  const resolvedPath = path.resolve(targetPath);
  const parentDir = opts.privateDirCheck
    ? ensurePrivateUserDir(path.dirname(resolvedPath))
    : path.dirname(resolvedPath);

  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new HostCopySessionError(
        'INVALID_STORE',
        `Refusing atomic write to symlink or non-file target: ${resolvedPath}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const tmpPath = path.join(
    parentDir,
    `.bp-atomic-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  const fd = fs.openSync(tmpPath, flags, opts.mode);
  try {
    writeAllFdSync(fd, payload, payload.length);
    if (typeof process.getuid === 'function') {
      fs.fchmodSync(fd, opts.mode);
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
  fsyncDirectoryBestEffort(parentDir);
}

function sanitizeSafeFileName(fileName: string): string {
  const base = path.basename(fileName).replace(/[\0/\\]/g, '_').trim();
  if (!base || base === '.' || base === '..') {
    return 'host-copy.xlsx';
  }
  return base;
}

function cloneSessionRecord(record: HostCopySessionRecord): HostCopySessionRecord {
  return {
    ...record,
    ...(record.lastDiffs ? { lastDiffs: record.lastDiffs.map((d) => ({ ...d })) } : {}),
  };
}

function makeIdentityMapKey(visitId: string, companyId: string): string {
  return `${visitId}\u0000${companyId}`;
}

function normalizeGrantValidity(result: GrantValidityCheckResult): { valid: boolean; reason?: string } {
  if (typeof result === 'boolean') {
    return { valid: result, reason: result ? undefined : 'Grant check returned false' };
  }
  return result;
}

function formatFieldDiffSummary(
  targetLabel: string,
  scopeSummary: string,
  diffs: HostCopyFieldDiff[],
): string {
  if (diffs.length === 0) {
    return UNPARSED_FILE_CHANGE_SUMMARY;
  }
  if (diffs.length === 1) {
    const first = diffs[0]!;
    return `${targetLabel}已改成 ${first.afterValue}，${scopeSummary}`;
  }
  const parts = diffs
    .slice(0, 3)
    .map((d) => `${d.headerLabel || d.field}=${d.afterValue}`)
    .join('、');
  const suffix = diffs.length > 3 ? ` 等 ${diffs.length} 项` : '';
  return `${targetLabel}已改成 ${parts}${suffix}，${scopeSummary}`;
}

function computeRowFieldDiffs(
  baselineRows: SpreadsheetRow[],
  editedRows: SpreadsheetRow[],
  headerByCanonical: Map<string, string>,
): HostCopyFieldDiff[] {
  const baseMap = new Map<string, SpreadsheetRow>();
  for (const row of baselineRows) {
    baseMap.set(makeIdentityMapKey(row.visitId, row.companyId), row);
  }
  const editedMap = new Map<string, SpreadsheetRow>();
  for (const row of editedRows) {
    editedMap.set(makeIdentityMapKey(row.visitId, row.companyId), row);
  }

  const allKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const row of editedRows) {
    const key = makeIdentityMapKey(row.visitId, row.companyId);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      allKeys.push(key);
    }
  }
  for (const row of baselineRows) {
    const key = makeIdentityMapKey(row.visitId, row.companyId);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      allKeys.push(key);
    }
  }

  const diffs: HostCopyFieldDiff[] = [];
  for (const key of allKeys) {
    const baseRow = baseMap.get(key);
    const editedRow = editedMap.get(key);
    const visitId = editedRow?.visitId ?? baseRow?.visitId ?? '';
    const companyId = editedRow?.companyId ?? baseRow?.companyId ?? '';

    const fieldNames = new Set<string>();
    if (baseRow) {
      for (const f of Object.keys(baseRow.fields)) {
        if (f !== 'visitId' && f !== 'companyId') fieldNames.add(f);
      }
    }
    if (editedRow) {
      for (const f of Object.keys(editedRow.fields)) {
        if (f !== 'visitId' && f !== 'companyId') fieldNames.add(f);
      }
    }

    for (const field of fieldNames) {
      const beforeValue = baseRow?.fields[field] ?? '';
      const afterValue = editedRow?.fields[field] ?? '';
      if (beforeValue !== afterValue) {
        const headerLabel = headerByCanonical.get(field);
        diffs.push({
          visitId,
          companyId,
          field,
          ...(headerLabel ? { headerLabel } : {}),
          beforeValue,
          afterValue,
        });
      }
    }
  }
  return diffs;
}

function buildSelectedObjectsFromDiffs(diffs: HostCopyFieldDiff[]): OperationSelectedObjectRef[] {
  const byObject = new Map<string, { visitId: string; companyId: string; fields: Set<string> }>();
  for (const diff of diffs) {
    const key = makeIdentityMapKey(diff.visitId, diff.companyId);
    let entry = byObject.get(key);
    if (!entry) {
      entry = { visitId: diff.visitId, companyId: diff.companyId, fields: new Set() };
      byObject.set(key, entry);
    }
    entry.fields.add(diff.field);
  }
  return Array.from(byObject.values()).map((entry) => ({
    visitId: entry.visitId,
    companyId: entry.companyId,
    fields: Array.from(entry.fields),
  }));
}

function formatDecisionLine(decision: HumanDecisionRecord): string {
  const parts: string[] = [decision.summary];
  if (decision.objectId) parts.push(`[对象: ${decision.objectId}]`);
  if (decision.reason) parts.push(`(理由: ${decision.reason})`);
  if (decision.status === 'conflict') parts.push('[状态: 冲突]');
  if (decision.supersededBy) parts.push(`[已被替代: ${decision.supersededBy}]`);
  return parts.join(' ');
}

/**
 * Generates an honest M1 product handoff manifest (`HandoffManifestRecord`) before switching
 * harnesses. Always sets `harnessIdentityStatus: 'unverified'`, preserves exact delivery states
 * (`allowed / delivered / not_delivered / unknown`), and strictly separates verified human
 * decisions, system-observed edits, attention items, and surfaced gaps.
 */
export function buildHandoffManifest(input: BuildHandoffManifestInput): HandoffManifestRecord {
  const generatedAt = input.now ?? Date.now();
  const branchId = sanitizeTrajectoryText(input.branchId, 96);
  const fromHarness = sanitizeTrajectoryText(input.fromHarness, 96);
  if (!branchId || !fromHarness) {
    throw new HostCopySessionError(
      'INVALID_STATE',
      'buildHandoffManifest requires non-empty branchId and fromHarness',
    );
  }

  const manifestId =
    sanitizeTrajectoryText(input.manifestId, 96) ||
    `manifest_${generatedAt.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const taskId = sanitizeTrajectoryText(input.taskId, 96) || undefined;
  const batonId = sanitizeTrajectoryText(input.batonId, 96) || undefined;
  const toHarness = sanitizeTrajectoryText(input.toHarness, 96) || undefined;

  const normalizedItems: HandoffManifestItem[] = [];
  const gapsSet = new Set<string>();
  const attentionSet = new Set<string>();
  const verifiedSet = new Set<string>();
  const observedSet = new Set<string>();

  for (const rawItem of input.items) {
    const state: HandoffItemDeliveryState = VALID_HANDOFF_STATES.has(rawItem.state)
      ? rawItem.state
      : 'unknown';
    const item: HandoffManifestItem = {
      itemId: sanitizeTrajectoryText(rawItem.itemId, 96) || `item_${normalizedItems.length + 1}`,
      label: sanitizeTrajectoryText(rawItem.label, 200) || '未命名材料',
      kind: rawItem.kind,
      state,
      ...(rawItem.versionRef ? { versionRef: sanitizeTrajectoryText(rawItem.versionRef, 120) } : {}),
      ...(rawItem.reason ? { reason: sanitizeTrajectoryText(rawItem.reason, 300) } : {}),
    };
    normalizedItems.push(item);

    if (item.state === 'not_delivered') {
      gapsSet.add(
        `[未送达] ${item.label}${item.reason ? `：${item.reason}` : '（新伙伴尚未收到此项材料）'}`,
      );
    } else if (item.state === 'unknown') {
      gapsSet.add(
        `[状态未知] ${item.label}${item.reason ? `：${item.reason}` : '（无独立送达依据，不能推定新伙伴已读取）'}`,
      );
    }
  }

  if (input.groupedDecisions) {
    for (const d of input.groupedDecisions.verifiedConfirmed) {
      verifiedSet.add(formatDecisionLine(d));
    }
    for (const d of input.groupedDecisions.observedOnly) {
      observedSet.add(formatDecisionLine(d));
    }
    for (const d of input.groupedDecisions.attentionRequired) {
      attentionSet.add(formatDecisionLine(d));
    }
  }

  if (input.decisions) {
    for (const d of input.decisions) {
      if (d.status === 'retracted') continue;
      const isExpired = typeof d.expiresAt === 'number' && d.expiresAt <= generatedAt;
      const isSuperseded = Boolean(d.supersededBy);
      if (d.status === 'conflict' || isExpired || isSuperseded) {
        const suffix = isExpired ? ' [状态: 已过期]' : '';
        attentionSet.add(`${formatDecisionLine(d)}${suffix}`);
      } else if (
        d.provenance === 'human_verified' &&
        ACTIVE_CONFIRMED_DECISION_STATUSES.has(d.status)
      ) {
        verifiedSet.add(formatDecisionLine(d));
      } else if (d.provenance === 'system_observed' || d.status === 'observed') {
        observedSet.add(formatDecisionLine(d));
      } else {
        attentionSet.add(`${formatDecisionLine(d)} [来源未核实: ${d.provenance}]`);
      }
    }
  }

  for (const s of input.verifiedDecisions ?? []) {
    const clean = sanitizeTrajectoryText(s, 400);
    if (clean) verifiedSet.add(clean);
  }
  for (const s of input.observedEdits ?? []) {
    const clean = sanitizeTrajectoryText(s, 400);
    if (clean) observedSet.add(clean);
  }
  for (const s of input.attentionItems ?? []) {
    const clean = sanitizeTrajectoryText(s, 400);
    if (clean) attentionSet.add(clean);
  }
  for (const s of input.gaps ?? []) {
    const clean = sanitizeTrajectoryText(s, 400);
    if (clean) gapsSet.add(clean);
  }

  for (const session of input.hostCopySessions ?? []) {
    if (session.status === 'conflict_locked') {
      attentionSet.add(
        `宿主副本会话 ${session.sessionId}（${session.targetLabel}）处于并发修改冲突锁状态，两份文件已保留待人决定`,
      );
      gapsSet.add(`[待决冲突] ${session.targetLabel} 的宿主修改尚未写回共享工作区`);
    } else if (session.status === 'active' || session.status === 'pending_handback') {
      gapsSet.add(`[未交还] 宿主私有副本 ${session.targetLabel} 尚未确认写回共享工作区`);
    }
  }

  return {
    version: 1,
    manifestId,
    ...(taskId ? { taskId } : {}),
    ...(batonId ? { batonId } : {}),
    branchId,
    fromHarness,
    ...(toHarness ? { toHarness } : {}),
    harnessIdentityStatus: 'unverified',
    generatedAt,
    items: normalizedItems,
    verifiedDecisions: Array.from(verifiedSet),
    observedEdits: Array.from(observedSet),
    attentionItems: Array.from(attentionSet),
    gaps: Array.from(gapsSet),
  };
}

export class HostCopySessionManager {
  readonly baseDir: string;
  readonly storePath: string;
  private readonly spreadsheetAdapter?: HostCopySpreadsheetAdapter;
  private readonly now: () => number;
  private readonly entries = new Map<string, PersistedHostCopySessionEntry>();
  private readonly order: string[] = [];

  constructor(opts: HostCopySessionManagerOptions = {}) {
    this.baseDir = assertPersistentNonCachePath(
      opts.baseDir ?? DEFAULT_HOST_COPIES_DIR,
      'host-copy baseDir',
    );
    this.storePath = assertPersistentNonCachePath(
      opts.storePath ?? path.join(this.baseDir, 'sessions.json'),
      'host-copy storePath',
    );
    this.spreadsheetAdapter =
      opts.spreadsheetAdapter === null
        ? undefined
        : (opts.spreadsheetAdapter ?? DEFAULT_HOST_COPY_SPREADSHEET_ADAPTER);
    this.now = opts.now ?? (() => Date.now());

    ensurePrivateUserDir(this.baseDir);
    ensurePrivateUserDir(path.dirname(this.storePath));
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(this.storePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new HostCopySessionError(
        'INVALID_STORE',
        `Refusing unsafe host-copy registry (symlink or non-file): ${this.storePath}`,
      );
    }
    if (lst.size > MAX_HOST_COPY_REGISTRY_BYTES) {
      throw new HostCopySessionError(
        'CAPACITY_EXCEEDED',
        `Host-copy registry exceeds ${MAX_HOST_COPY_REGISTRY_BYTES} bytes`,
      );
    }

    const raw = fs.readFileSync(this.storePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new HostCopySessionError(
        'INVALID_STORE',
        `Failed to parse host-copy registry JSON: ${(err as Error).message}`,
      );
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      (parsed as PersistedHostCopyRegistryFile).version !== 1 ||
      !Array.isArray((parsed as PersistedHostCopyRegistryFile).sessions)
    ) {
      throw new HostCopySessionError('INVALID_STORE', 'Invalid host-copy registry structure');
    }

    for (const item of (parsed as PersistedHostCopyRegistryFile).sessions) {
      if (!item?.record?.sessionId || !item.baselineSnapshotPath) continue;
      this.entries.set(item.record.sessionId, {
        record: cloneSessionRecord(item.record),
        baselineSnapshotPath: item.baselineSnapshotPath,
      });
      this.order.push(item.record.sessionId);
    }
  }

  private persistCandidateState(
    nextEntries: Map<string, PersistedHostCopySessionEntry>,
    nextOrder: string[],
  ): void {
    const fileObj: PersistedHostCopyRegistryFile = {
      version: 1,
      sessions: nextOrder
        .map((id) => nextEntries.get(id))
        .filter((e): e is PersistedHostCopySessionEntry => Boolean(e))
        .map((e) => ({
          record: cloneSessionRecord(e.record),
          baselineSnapshotPath: e.baselineSnapshotPath,
        })),
    };
    const payload = Buffer.from(`${JSON.stringify(fileObj, null, 2)}\n`, 'utf8');
    if (payload.length > MAX_HOST_COPY_REGISTRY_BYTES) {
      throw new HostCopySessionError(
        'CAPACITY_EXCEEDED',
        `Host-copy registry exceeds ${MAX_HOST_COPY_REGISTRY_BYTES} bytes`,
      );
    }
    writeFileAtomicSync(this.storePath, payload, { mode: 0o600, privateDirCheck: true });

    this.entries.clear();
    for (const [k, v] of nextEntries.entries()) {
      this.entries.set(k, v);
    }
    this.order.length = 0;
    this.order.push(...nextOrder);
  }

  /**
   * Creates a host-private editable copy of a shared file under `~/.batonpass/host-copies/`
   * (`0o700` dir, `0o600` files) along with an immutable frozen baseline snapshot for diffing.
   */
  createEditableCopy(input: CreateEditableCopyInput): HostCopySessionRecord {
    const branchId = sanitizeTrajectoryText(input.branchId, 96);
    if (!branchId) {
      throw new HostCopySessionError('INVALID_STATE', 'branchId is required');
    }

    const resolvedSource = path.resolve(input.sourceFilePath);
    assertRegularNonSymlinkFile(resolvedSource, 'sourceFilePath');

    const sourceBytes = fs.readFileSync(resolvedSource);
    const baselineDigest = sha256Buffer(sourceBytes);
    const ts = this.now();
    const sessionId =
      sanitizeTrajectoryText(input.sessionId, 96) ||
      `hc_${ts.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

    if (this.entries.has(sessionId)) {
      throw new HostCopySessionError('INVALID_STATE', `Host copy session "${sessionId}" already exists`);
    }

    const sessionDir = ensurePrivateUserDir(path.join(this.baseDir, sessionId));
    const safeName = sanitizeSafeFileName(path.basename(resolvedSource));
    const ext = path.extname(safeName) || '.xlsx';
    const privateCopyPath = path.join(sessionDir, safeName);
    const baselineSnapshotPath = path.join(sessionDir, `baseline-frozen${ext}`);

    writeFileAtomicSync(baselineSnapshotPath, sourceBytes, { mode: 0o600, privateDirCheck: true });
    writeFileAtomicSync(privateCopyPath, sourceBytes, { mode: 0o600, privateDirCheck: true });

    const defaultLabel = path.basename(safeName, ext) || safeName;
    const targetLabel = sanitizeTrajectoryText(input.targetLabel, 120) || defaultLabel;
    const scopeSummary =
      sanitizeTrajectoryText(input.scopeSummary, 160) || DEFAULT_HOST_COPY_SCOPE_SUMMARY;
    const taskId = sanitizeTrajectoryText(input.taskId, 96) || undefined;
    const templateId = sanitizeTrajectoryText(input.templateId, 96) || undefined;

    const record: HostCopySessionRecord = {
      version: 1,
      sessionId,
      ...(taskId ? { taskId } : {}),
      branchId,
      sourceFilePath: resolvedSource,
      privateCopyPath,
      baselineDigest,
      ...(templateId ? { templateId } : {}),
      targetLabel,
      scopeSummary,
      status: 'active',
      createdAt: ts,
      updatedAt: ts,
    };

    const nextEntries = new Map(this.entries);
    nextEntries.set(sessionId, { record, baselineSnapshotPath });
    const nextOrder = [...this.order, sessionId];
    this.persistCandidateState(nextEntries, nextOrder);

    return cloneSessionRecord(record);
  }

  /**
   * Optional collapsed-by-default "在副本试一次" helper: creates an isolated trial copy inside
   * the private session directory without modifying the shared file or broadening `scopeSummary`.
   */
  createDemoTrialCopy(sessionId: string): DemoTrialCopyResult {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      throw new HostCopySessionError('SESSION_NOT_FOUND', `Host copy session "${sessionId}" not found`);
    }
    if (entry.record.status === 'discarded') {
      throw new HostCopySessionError(
        'INVALID_STATE',
        `Cannot create demo trial copy for discarded session "${sessionId}"`,
      );
    }

    assertRegularNonSymlinkFile(entry.record.privateCopyPath, 'privateCopyPath');
    const copyBytes = fs.readFileSync(entry.record.privateCopyPath);
    const sessionDir = ensurePrivateUserDir(path.dirname(entry.record.privateCopyPath));
    const safeName = sanitizeSafeFileName(path.basename(entry.record.privateCopyPath));
    const demoTrialCopyPath = path.join(sessionDir, `demo-trial-${safeName}`);

    writeFileAtomicSync(demoTrialCopyPath, copyBytes, { mode: 0o600, privateDirCheck: true });

    const updatedRecord: HostCopySessionRecord = {
      ...cloneSessionRecord(entry.record),
      demoTrialCopyPath,
      updatedAt: this.now(),
    };
    const nextEntries = new Map(this.entries);
    nextEntries.set(sessionId, { ...entry, record: updatedRecord });
    this.persistCandidateState(nextEntries, [...this.order]);

    return {
      session: cloneSessionRecord(updatedRecord),
      demoTrialCopyPath,
      scopeSummary: updatedRecord.scopeSummary,
      autoPromoted: false,
    };
  }

  /**
   * Compares the host-private editable copy against its frozen baseline field-by-field
   * (strictly by `(visitId, companyId)` + canonical column name, never row number).
   * Honestly returns `"看见文件变化，未找到表格记录"` when unparseable or non-tabular.
   */
  previewHandbackDiff(
    sessionId: string,
    opts: PreviewHandbackDiffOptions = {},
  ): HostCopyHandbackPreview {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      throw new HostCopySessionError('SESSION_NOT_FOUND', `Host copy session "${sessionId}" not found`);
    }
    const { record, baselineSnapshotPath } = entry;
    assertRegularNonSymlinkFile(record.privateCopyPath, 'privateCopyPath');

    const privateBytes = fs.readFileSync(record.privateCopyPath);
    const privateCopyDigest = sha256Buffer(privateBytes);

    let currentSourceDigest: string | null = null;
    try {
      assertRegularNonSymlinkFile(record.sourceFilePath, 'sourceFilePath');
      currentSourceDigest = sha256Buffer(fs.readFileSync(record.sourceFilePath));
    } catch {
      currentSourceDigest = null;
    }
    const sharedSourceChanged = currentSourceDigest !== record.baselineDigest;

    if (privateCopyDigest === record.baselineDigest) {
      return {
        sessionId,
        hasChanges: false,
        parseStatus: 'unchanged',
        humanSummary: '私有副本尚未修改',
        scopeSummary: record.scopeSummary,
        diffs: [],
        baselineDigest: record.baselineDigest,
        privateCopyDigest,
        currentSourceDigest,
        sharedSourceChanged,
      };
    }

    const adapter = opts.spreadsheetAdapter ?? this.spreadsheetAdapter;
    if (!adapter) {
      return {
        sessionId,
        hasChanges: true,
        parseStatus: 'unparsed_file_change',
        humanSummary: UNPARSED_FILE_CHANGE_SUMMARY,
        scopeSummary: record.scopeSummary,
        diffs: [],
        baselineDigest: record.baselineDigest,
        privateCopyDigest,
        currentSourceDigest,
        sharedSourceChanged,
      };
    }

    const parseOpts = {
      ...(opts.mapping ? { mapping: opts.mapping } : {}),
      ...(opts.strictMapping !== undefined ? { strictMapping: opts.strictMapping } : {}),
    };
    const baselineParse = adapter.parseWorkbook(baselineSnapshotPath, parseOpts);
    const editedParse = adapter.parseWorkbook(record.privateCopyPath, parseOpts);

    if (baselineParse.status !== 'ok' || editedParse.status !== 'ok') {
      const hazards = new Set<SpreadsheetHazardCode>();
      const hazardDetails: string[] = [];
      if (baselineParse.status === 'needs_identification') {
        for (const r of baselineParse.reasons) hazards.add(r);
        for (const d of baselineParse.details) hazardDetails.push(`[baseline] ${d}`);
      }
      if (editedParse.status === 'needs_identification') {
        for (const r of editedParse.reasons) hazards.add(r);
        for (const d of editedParse.details) hazardDetails.push(`[privateCopy] ${d}`);
      }
      return {
        sessionId,
        hasChanges: true,
        parseStatus: 'unparsed_file_change',
        humanSummary: UNPARSED_FILE_CHANGE_SUMMARY,
        scopeSummary: record.scopeSummary,
        diffs: [],
        baselineDigest: record.baselineDigest,
        privateCopyDigest,
        currentSourceDigest,
        sharedSourceChanged,
        hazards: Array.from(hazards),
        hazardDetails,
      };
    }

    const headerByCanonical = new Map<string, string>();
    for (let i = 0; i < editedParse.canonicalHeaders.length; i += 1) {
      const canonical = editedParse.canonicalHeaders[i];
      const rawHeader = editedParse.headers[i];
      if (canonical && rawHeader) {
        headerByCanonical.set(canonical, rawHeader);
      }
    }

    const diffs = computeRowFieldDiffs(baselineParse.rows, editedParse.rows, headerByCanonical);
    if (diffs.length === 0) {
      return {
        sessionId,
        hasChanges: true,
        parseStatus: 'non_table_change',
        humanSummary: UNPARSED_FILE_CHANGE_SUMMARY,
        scopeSummary: record.scopeSummary,
        diffs: [],
        baselineDigest: record.baselineDigest,
        privateCopyDigest,
        currentSourceDigest,
        sharedSourceChanged,
      };
    }

    const humanSummary = formatFieldDiffSummary(record.targetLabel, record.scopeSummary, diffs);

    if (record.status === 'active' || record.status === 'pending_handback') {
      const updatedRecord: HostCopySessionRecord = {
        ...cloneSessionRecord(record),
        status: 'pending_handback',
        lastDiffs: diffs.map((d) => ({ ...d })),
        updatedAt: this.now(),
      };
      const nextEntries = new Map(this.entries);
      nextEntries.set(sessionId, { ...entry, record: updatedRecord });
      this.persistCandidateState(nextEntries, [...this.order]);
    }

    return {
      sessionId,
      hasChanges: true,
      parseStatus: 'ok',
      humanSummary,
      scopeSummary: record.scopeSummary,
      diffs,
      baselineDigest: record.baselineDigest,
      privateCopyDigest,
      currentSourceDigest,
      sharedSourceChanged,
    };
  }

  /**
   * Commits the host-private copy back to the shared source file through `DurableOperationLog`:
   * 1. Check lock + grant validity + concurrent shared file modification (`conflict_locked` preserves both).
   * 2. Persist intent BEFORE any side effect (`operationLog.recordIntent`).
   * 3. Pre-publish recheck of grant + live shared file SHA-256 right before atomic rename.
   * 4. Atomic write-back + mandatory read-back verification (digest + parsed field values).
   * 5. Record explicit `human_verified / confirmed / this_task` decision payload & mark view backfill.
   */
  commitHandback(sessionId: string, opts: CommitHandbackOptions): CommitHandbackResult {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      throw new HostCopySessionError('SESSION_NOT_FOUND', `Host copy session "${sessionId}" not found`);
    }
    const { record } = entry;
    if (record.status === 'discarded') {
      throw new HostCopySessionError(
        'INVALID_STATE',
        `Cannot commit discarded host copy session "${sessionId}"`,
      );
    }
    if (record.status === 'committed') {
      return {
        status: 'no_op',
        session: cloneSessionRecord(record),
        diffs: record.lastDiffs ? record.lastDiffs.map((d) => ({ ...d })) : [],
        humanSummary: '该宿主副本修改已提交，无需重复写回',
      };
    }

    if (opts.operationLog.isTargetLocked(record.sourceFilePath)) {
      throw new HostCopySessionError(
        'TARGET_LOCKED',
        `Target file "${record.sourceFilePath}" is locked in DurableOperationLog pending human resolution`,
      );
    }

    if (opts.verifyGrantValid) {
      const check = normalizeGrantValidity(opts.verifyGrantValid(opts.expectedGrantGeneration));
      if (!check.valid) {
        throw new HostCopySessionError(
          'GRANT_INVALID',
          `Grant validation failed before handback commit: ${check.reason ?? 'invalid grant'}`,
        );
      }
    }

    const preview = this.previewHandbackDiff(sessionId, {
      mapping: opts.mapping,
      strictMapping: opts.strictMapping,
      spreadsheetAdapter: opts.spreadsheetAdapter,
    });

    if (!preview.hasChanges) {
      return {
        status: 'no_op',
        session: this.getSession(sessionId)!,
        diffs: [],
        humanSummary: preview.humanSummary,
      };
    }

    const sourceStat = assertRegularNonSymlinkFile(record.sourceFilePath, 'sourceFilePath');
    const liveSourceBytesBeforeIntent = fs.readFileSync(record.sourceFilePath);
    const liveSourceDigestBeforeIntent = sha256Buffer(liveSourceBytesBeforeIntent);

    if (
      liveSourceDigestBeforeIntent !== record.baselineDigest &&
      !opts.forceOverwriteAfterConflictReview
    ) {
      return this.lockConflictSession(
        entry,
        liveSourceBytesBeforeIntent,
        liveSourceDigestBeforeIntent,
        preview.privateCopyDigest,
        '共享源文件在宿主编辑期间已被修改，已锁定冲突并保留两份文件供人工决定，未覆盖共享文件。',
      );
    }

    const privateBytes = fs.readFileSync(record.privateCopyPath);
    const privateCopyDigest = sha256Buffer(privateBytes);
    const ts = this.now();
    const txId =
      opts.txId ||
      `tx_handback_${sessionId.slice(0, 64)}_${privateCopyDigest.slice(0, 12)}`;

    const firstDiff = preview.diffs[0];
    const objectId = firstDiff
      ? `${firstDiff.visitId}:${firstDiff.companyId}`
      : record.targetLabel;
    const decisionId = `dec_handback_${sessionId.slice(0, 48)}_${privateCopyDigest.slice(0, 8)}`;
    const decisionSummary =
      sanitizeTrajectoryText(opts.decisionSummary, 400) || preview.humanSummary;
    const decisionReason =
      sanitizeTrajectoryText(opts.reason, 400) ||
      `宿主副本「${record.targetLabel}」人工修改确认交还（${record.scopeSummary}）`;

    const decisionPayload: HandbackDecisionPayload = {
      decisionId,
      source: 'human_edit',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_task',
      branchId: record.branchId,
      ...(record.taskId ? { taskId: record.taskId } : {}),
      objectId,
      ...(firstDiff ? { targetObject: firstDiff.field, value: firstDiff.afterValue } : {}),
      summary: decisionSummary,
      reason: decisionReason,
      ...(opts.expectedWorkspaceRevision !== undefined
        ? { workspaceRevision: opts.expectedWorkspaceRevision }
        : {}),
      evidence: `host_edit_handback txId=${txId} digest=${privateCopyDigest.slice(0, 16)}`,
    };

    // Guardrail 1: Persist durable operation intent BEFORE any side effect on shared file.
    opts.operationLog.recordIntent({
      txId,
      kind: 'host_edit_handback',
      sourceRef: record.privateCopyPath,
      targetRef: record.sourceFilePath,
      baselineDigest: record.baselineDigest,
      selectedObjects:
        preview.diffs.length > 0 ? buildSelectedObjectsFromDiffs(preview.diffs) : undefined,
      expectedWorkspaceRevision: opts.expectedWorkspaceRevision,
      expectedGrantGeneration: opts.expectedGrantGeneration,
      oldValueDigest: liveSourceDigestBeforeIntent,
      candidateValueDigest: privateCopyDigest,
      candidatePath: record.privateCopyPath,
      decisionRef: decisionPayload.decisionId,
      viewsToBackfill: ['host_copy_session', 'human_decisions'],
      evidence: `sessionId=${sessionId} scope=${record.scopeSummary}`,
    });

    opts.crashHook?.('after_intent_saved');
    opts.beforePrePublishRecheck?.();

    // Pre-publish recheck: verify grant generation AND live shared file digest immediately before rename.
    if (opts.verifyGrantValid) {
      const recheck = normalizeGrantValidity(opts.verifyGrantValid(opts.expectedGrantGeneration));
      if (!recheck.valid) {
        opts.operationLog.markCancelled(
          txId,
          `Grant invalidated before publish: ${recheck.reason ?? 'invalid grant'}`,
        );
        throw new HostCopySessionError(
          'GRANT_INVALID',
          `Grant invalidated before handback publish: ${recheck.reason ?? 'invalid grant'}`,
        );
      }
    }

    assertRegularNonSymlinkFile(record.sourceFilePath, 'sourceFilePath');
    const liveSourceBytesAtPublish = fs.readFileSync(record.sourceFilePath);
    const liveSourceDigestAtPublish = sha256Buffer(liveSourceBytesAtPublish);
    if (liveSourceDigestAtPublish !== liveSourceDigestBeforeIntent) {
      opts.operationLog.markCancelled(
        txId,
        `Concurrent modification detected before publish (expected ${liveSourceDigestBeforeIntent}, observed ${liveSourceDigestAtPublish})`,
      );
      return this.lockConflictSession(
        entry,
        liveSourceBytesAtPublish,
        liveSourceDigestAtPublish,
        privateCopyDigest,
        '发布前复核发现共享源文件刚刚被并发修改，已取消写入并保留两份文件供人工决定。',
      );
    }

    // Mark publishing & atomically write private copy to shared source file.
    opts.operationLog.markPublishing(txId);
    const sharedFileMode = (sourceStat.mode & 0o777) || 0o644;
    writeFileAtomicSync(record.sourceFilePath, privateBytes, {
      mode: sharedFileMode,
      privateDirCheck: false,
    });

    // Mandatory read-back verification.
    const readbackBytes = fs.readFileSync(record.sourceFilePath);
    const readbackDigest = sha256Buffer(readbackBytes);
    if (readbackDigest !== privateCopyDigest) {
      opts.operationLog.markIndeterminateLocked(
        txId,
        `Read-back SHA-256 mismatch after atomic publish (expected ${privateCopyDigest}, got ${readbackDigest})`,
      );
      throw new HostCopySessionError(
        'READBACK_VERIFICATION_FAILED',
        `Handback read-back SHA-256 mismatch for "${record.sourceFilePath}"`,
      );
    }

    const adapter = opts.spreadsheetAdapter ?? this.spreadsheetAdapter;
    if (adapter && preview.parseStatus === 'ok' && preview.diffs.length > 0) {
      const reparsed = adapter.parseWorkbook(record.sourceFilePath, {
        ...(opts.mapping ? { mapping: opts.mapping } : {}),
        ...(opts.strictMapping !== undefined ? { strictMapping: opts.strictMapping } : {}),
      });
      if (reparsed.status !== 'ok') {
        opts.operationLog.markIndeterminateLocked(
          txId,
          `Read-back workbook parse returned needs_identification: ${reparsed.reasons.join(', ')}`,
        );
        throw new HostCopySessionError(
          'READBACK_VERIFICATION_FAILED',
          `Handback read-back workbook failed verification: ${reparsed.reasons.join(', ')}`,
        );
      }
      const reparsedById = new Map<string, SpreadsheetRow>();
      for (const row of reparsed.rows) {
        reparsedById.set(makeIdentityMapKey(row.visitId, row.companyId), row);
      }
      for (const diff of preview.diffs) {
        const row = reparsedById.get(makeIdentityMapKey(diff.visitId, diff.companyId));
        const actual = row?.fields[diff.field] ?? '';
        if (actual !== diff.afterValue) {
          opts.operationLog.markIndeterminateLocked(
            txId,
            `Read-back field mismatch on ${diff.visitId}/${diff.companyId}.${diff.field}: expected "${diff.afterValue}", got "${actual}"`,
          );
          throw new HostCopySessionError(
            'READBACK_VERIFICATION_FAILED',
            `Handback read-back mismatch on ${diff.visitId}/${diff.companyId}.${diff.field}`,
          );
        }
      }
    }

    opts.operationLog.markPublished(
      txId,
      `readbackVerified=true sha256=${readbackDigest} diffs=${preview.diffs.length}`,
    );

    opts.crashHook?.('after_publish_before_decision');

    // Persist confirmed human decision if callback provided (fail-closed: never swallow errors).
    let effectiveDecisionId = decisionPayload.decisionId;
    if (opts.recordHumanDecision) {
      const saved = opts.recordHumanDecision(decisionPayload);
      if (saved?.decisionId) {
        effectiveDecisionId = saved.decisionId;
      }
      opts.operationLog.markViewBackfilled(txId, 'human_decisions');
    }

    const updatedRecord: HostCopySessionRecord = {
      ...cloneSessionRecord(record),
      status: 'committed',
      lastDiffs: preview.diffs.map((d) => ({ ...d })),
      committedTxId: txId,
      decisionId: effectiveDecisionId,
      updatedAt: ts,
    };
    const nextEntries = new Map(this.entries);
    nextEntries.set(sessionId, { ...entry, record: updatedRecord });
    this.persistCandidateState(nextEntries, [...this.order]);

    opts.operationLog.markViewBackfilled(txId, 'host_copy_session');

    if (!opts.recordHumanDecision && !opts.deferDecisionBackfill) {
      opts.operationLog.markViewBackfilled(txId, 'human_decisions');
    }

    opts.crashHook?.('after_decision_before_reconcile');

    if (!opts.deferDecisionBackfill) {
      opts.operationLog.markReconciled(
        txId,
        `sessionId=${sessionId} decisionId=${effectiveDecisionId}`,
      );
    }

    return {
      status: 'committed',
      txId,
      session: cloneSessionRecord(updatedRecord),
      diffs: preview.diffs,
      humanSummary: preview.humanSummary,
      mergedDigest: readbackDigest,
      readbackVerified: true,
      decisionPayload: {
        ...decisionPayload,
        decisionId: effectiveDecisionId,
      },
    };
  }

  private lockConflictSession(
    entry: PersistedHostCopySessionEntry,
    liveSourceBytes: Buffer,
    currentSourceDigest: string,
    privateCopyDigest: string,
    message: string,
  ): CommitHandbackConflictResult {
    const ts = this.now();
    const sessionDir = ensurePrivateUserDir(path.dirname(entry.record.privateCopyPath));
    const safeName = sanitizeSafeFileName(path.basename(entry.record.sourceFilePath));
    const conflictSharedSnapshotPath = path.join(
      sessionDir,
      `conflict-shared-${ts}-${safeName}`,
    );
    writeFileAtomicSync(conflictSharedSnapshotPath, liveSourceBytes, {
      mode: 0o600,
      privateDirCheck: true,
    });

    const lockedRecord: HostCopySessionRecord = {
      ...cloneSessionRecord(entry.record),
      status: 'conflict_locked',
      updatedAt: ts,
    };
    const nextEntries = new Map(this.entries);
    nextEntries.set(entry.record.sessionId, { ...entry, record: lockedRecord });
    this.persistCandidateState(nextEntries, [...this.order]);

    return {
      status: 'conflict_locked',
      session: cloneSessionRecord(lockedRecord),
      baselineDigest: entry.record.baselineDigest,
      currentSourceDigest,
      privateCopyDigest,
      sharedFilePath: entry.record.sourceFilePath,
      privateCopyPath: entry.record.privateCopyPath,
      conflictSharedSnapshotPath,
      message,
    };
  }

  discardSession(sessionId: string): HostCopySessionRecord {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      throw new HostCopySessionError('SESSION_NOT_FOUND', `Host copy session "${sessionId}" not found`);
    }
    if (entry.record.status === 'committed') {
      throw new HostCopySessionError(
        'INVALID_STATE',
        `Cannot discard already-committed host copy session "${sessionId}"`,
      );
    }
    const updatedRecord: HostCopySessionRecord = {
      ...cloneSessionRecord(entry.record),
      status: 'discarded',
      updatedAt: this.now(),
    };
    const nextEntries = new Map(this.entries);
    nextEntries.set(sessionId, { ...entry, record: updatedRecord });
    this.persistCandidateState(nextEntries, [...this.order]);
    return cloneSessionRecord(updatedRecord);
  }

  getSession(sessionId: string): HostCopySessionRecord | null {
    const entry = this.entries.get(sessionId);
    return entry ? cloneSessionRecord(entry.record) : null;
  }

  listSessions(filter?: {
    branchId?: string;
    taskId?: string;
    status?: HostCopySessionStatus;
  }): HostCopySessionRecord[] {
    const result: HostCopySessionRecord[] = [];
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const entry = this.entries.get(this.order[i]!);
      if (!entry) continue;
      if (filter?.branchId && entry.record.branchId !== filter.branchId) continue;
      if (filter?.taskId && entry.record.taskId !== filter.taskId) continue;
      if (filter?.status && entry.record.status !== filter.status) continue;
      result.push(cloneSessionRecord(entry.record));
    }
    return result;
  }

  buildHandoffManifest(
    input: Omit<BuildHandoffManifestInput, 'hostCopySessions'> & {
      includeManagerSessions?: boolean;
      hostCopySessions?: HostCopySessionRecord[];
    },
  ): HandoffManifestRecord {
    const sessions =
      input.hostCopySessions ??
      (input.includeManagerSessions !== false
        ? this.listSessions({
            branchId: input.branchId,
            ...(input.taskId ? { taskId: input.taskId } : {}),
          })
        : []);
    return buildHandoffManifest({
      ...input,
      hostCopySessions: sessions,
      now: input.now ?? this.now(),
    });
  }
}
