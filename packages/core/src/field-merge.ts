/**
 * M2 §2.2: Field-Level 3-Way Merge Engine (`FieldMergeEngine`).
 * Implements the exact flowchart and safety invariants in
 * `HARNESS_OF_HARNESSES_LANDING_REVIEW.md` §2.2 & `HARNESS_OF_HARNESSES_LANDING_FINAL.md` §四 M2:
 *
 * 1. Freeze `base` (B), `target` (O), and `source` (T) bytes + SHA-256 into an app-private
 *    persistent staging directory (NEVER `~/Library/Caches`).
 * 2. Parse strictly with a fixed-template workbook adapter. Any `needs_identification` hazard
 *    (formula, multiple/hidden sheets, comments, external links, duplicate ID, missing identity
 *    columns, unmapped column change) immediately stops at `needs_identification` and preserves
 *    both originals untouched.
 * 3. Address every cell strictly by `(visitId, companyId)` + canonical column name — NEVER by
 *    worksheet row number. Survives row swaps, template V1->V2 switches, and placing a different
 *    company at the original row index.
 * 4. Four-branch 3-way decision per selected cell:
 *    - `target === source` -> `skip_already_equal`
 *    - `source === base`   -> `skip_unchanged`
 *    - `target === base`   -> `clean_apply`
 *    - both changed differently -> `hold_conflict` (kept privately, NEVER written to shared dir,
 *      NEVER advances target, NEVER writes `human_cherrypick` until explicit human resolution).
 * 5. Decision conflict reminder: compares resulting values against active confirmed human decisions
 *    (e.g. `arrivalTime = 09:30`), reporting discrepancies in `decisionConflicts` WITHOUT ever
 *    silently overwriting them back.
 * 6. Pre-publish recheck right before atomic commit: re-verifies live target SHA-256 (rejecting
 *    post-preview Save-As drift), grant validity, and selected scope; writes via
 *    `DurableOperationLog` and performs mandatory full read-back verification of every modified
 *    and preserved field!
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FieldMergeCellOutcome,
  FieldMergeDecisionConflict,
  FieldMergeItemPlan,
  FieldMergePreviewPlan,
  HumanDecisionProvenance,
  HumanDecisionRecord,
  HumanDecisionScope,
  HumanDecisionStatus,
  OperationSelectedObjectRef,
  SpreadsheetHazardCode,
  SpreadsheetParseOk,
  SpreadsheetParseResult,
  SpreadsheetRow,
  TemplateColumnMapping,
} from '@batonpass/protocol';
import { writeAllFdSync } from './fast-fs-client.js';
import {
  assertPersistentNonCachePath,
  type GrantValidityCheckResult,
  type HostOperationLogPort,
} from './host-copy-session.js';
import { ensurePrivateUserDir } from './live-state.js';
import { computeCanonicalDigest } from './operation-log.js';
import { parseTemplateWorkbook, writeTemplateWorkbook } from './spreadsheet-template.js';
import { sanitizeTrajectoryText } from './trajectory-store.js';

export const DEFAULT_FIELD_MERGE_SPREADSHEET_ADAPTER: FieldMergeSpreadsheetAdapter = {
  parseWorkbook: (filePath, opts) => parseTemplateWorkbook(filePath, opts),
  writeWorkbook: (filePath, input) => writeTemplateWorkbook(filePath, input),
};

const ACTIVE_CONFIRMED_DECISION_STATUSES = new Set<HumanDecisionStatus>([
  'confirmed',
  'received',
  'applied',
  'verified',
]);

export type FieldMergeErrorCode =
  | 'UNSAFE_STORAGE_PATH'
  | 'INVALID_FILE'
  | 'MISSING_ADAPTER'
  | 'INVALID_PLAN'
  | 'READBACK_VERIFICATION_FAILED';

export class FieldMergeError extends Error {
  readonly code: FieldMergeErrorCode;

  constructor(code: FieldMergeErrorCode, message: string) {
    super(message);
    this.name = 'FieldMergeError';
    this.code = code;
  }
}

/** Structural port compatible with `spreadsheet-template.ts` (`parseTemplateWorkbook`, `writeTemplateWorkbook`). */
export interface FieldMergeSpreadsheetAdapter {
  parseWorkbook(
    filePath: string,
    opts?: { mapping?: TemplateColumnMapping; strictMapping?: boolean },
  ): SpreadsheetParseResult;
  writeWorkbook(
    filePath: string,
    input: {
      sheetName?: string;
      headers: string[];
      rows: Array<Record<string, string>>;
      mapping?: TemplateColumnMapping;
    },
  ): { fileSha256: string; byteLength: number };
}

export interface FieldMergeCellSelector {
  visitId: string;
  companyId: string;
  /** Canonical column name (must NOT be `visitId` or `companyId`). */
  field: string;
}

export type FieldConflictResolution =
  | { choice: 'keep_target' }
  | { choice: 'take_source' }
  | { choice: 'custom'; customValue: string };

/**
 * Active human decision reference used to emit non-mutating decision conflict alerts.
 * Accepts either explicit `(visitId, companyId, field, value)` OR a standard `HumanDecisionRecord`.
 */
export interface FieldMergeActiveDecision {
  decisionId: string;
  summary: string;
  visitId?: string;
  companyId?: string;
  objectId?: string;
  targetObject?: string;
  field?: string;
  value?: string;
  provenance?: HumanDecisionProvenance;
  status?: HumanDecisionStatus;
  scope?: HumanDecisionScope;
  taskId?: string;
  expiresAt?: number;
  supersededBy?: string;
}

export interface FieldMergeEngineOptions {
  /** Spreadsheet template adapter (injected or supplied by default once `spreadsheet-template.ts` lands). */
  spreadsheetAdapter?: FieldMergeSpreadsheetAdapter;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface PlanFieldCherryPickInput {
  mergeId?: string;
  baseFilePath: string;
  targetFilePath: string;
  sourceFilePath: string;
  selectedCells: FieldMergeCellSelector[];
  baseMapping?: TemplateColumnMapping;
  targetMapping?: TemplateColumnMapping;
  sourceMapping?: TemplateColumnMapping;
  /** Optional output template mapping (e.g. migrating target from V1 to V2 during merge). */
  outputMapping?: TemplateColumnMapping;
  strictMapping?: boolean;
  /** Active human decisions (from `HumanDecisionStore` or structured list) to check for conflicts. */
  activeDecisions?: Array<FieldMergeActiveDecision | HumanDecisionRecord>;
  /** App-private persistent staging directory (NEVER `~/Library/Caches`). */
  privateStagingDir: string;
  /** Optional explicit conflict resolutions keyed by `makeCellKey(visitId, companyId, field)`. */
  conflictResolutions?: Record<string, FieldConflictResolution>;
}

/**
 * Full plan returned by `planFieldCherryPick`, extending `FieldMergePreviewPlan` with frozen
 * staging anchors needed for verified commit.
 */
export interface FieldMergePlan extends FieldMergePreviewPlan {
  frozenBasePath: string;
  frozenTargetPath: string;
  frozenSourcePath: string;
  privateStagingDir: string;
  candidateDraftDigest?: string;
  targetSheetName?: string;
  baseMapping?: TemplateColumnMapping;
  targetMapping?: TemplateColumnMapping;
  sourceMapping?: TemplateColumnMapping;
  outputMapping?: TemplateColumnMapping;
  strictMapping?: boolean;
  selectedScopeSignature: string;
}

export interface FieldMergeDecisionPayload {
  decisionId: string;
  source: 'human_cherrypick';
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

export type FieldMergeCrashStage =
  | 'after_intent_saved'
  | 'after_publish_before_decision'
  | 'after_decision_before_reconcile';

export interface CommitFieldCherryPickInput {
  plan: FieldMergePlan;
  approvedAt: number;
  approvalGrantGeneration?: number;
  expectedWorkspaceRevision?: number;
  /** Explicit human choices resolving any `hold_conflict` items before publishing. */
  conflictResolutions?: Record<string, FieldConflictResolution>;
  /** Optional explicit approved cell list; if provided, must match `plan.items` scope exactly. */
  approvedSelection?: FieldMergeCellSelector[];
  operationLog: HostOperationLogPort;
  /** Mandatory grant check run before intent and again right before publish. */
  verifyGrantValid: (expectedGrantGeneration?: number) => GrantValidityCheckResult;
  branchId?: string;
  taskId?: string;
  reason?: string;
  /** Optional callback to persist `human_cherrypick` decision into `HumanDecisionStore`. */
  recordHumanDecision?: (payload: FieldMergeDecisionPayload) => { decisionId: string };
  deferDecisionBackfill?: boolean;
  /** Deterministic hook invoked right before final pre-publish recheck (for concurrent Save-As tests). */
  beforePrePublishRecheck?: () => void;
  /** Deterministic crash-injection hook for verifying all 3 Codex §2.1 interruption points. */
  crashHook?: (stage: FieldMergeCrashStage) => void;
}

export interface CommitFieldCherryPickResult {
  status:
    | 'committed'
    | 'no_op'
    | 'rejected_needs_identification'
    | 'rejected_unresolved_conflict'
    | 'rejected_stale_target'
    | 'rejected_grant_invalid'
    | 'rejected_scope_mismatch'
    | 'rejected_target_locked';
  txId?: string;
  mergedTargetDigest?: string;
  appliedItems: FieldMergeItemPlan[];
  preservedCount: number;
  decisionPayload?: FieldMergeDecisionPayload;
  decisionConflicts: FieldMergeDecisionConflict[];
  readbackVerified: boolean;
  alreadyApplied?: boolean;
  reason?: string;
}

export function makeCellResolutionKey(visitId: string, companyId: string, field: string): string {
  return `${visitId}:${companyId}:${field}`;
}

function makeRowIdentityKey(visitId: string, companyId: string): string {
  return `${visitId}\u0000${companyId}`;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function canonicalStringDigest(value: unknown): string {
  return computeCanonicalDigest(value);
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

function assertRegularNonSymlinkFile(filePath: string, label: string): fs.Stats {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    throw new FieldMergeError(
      'INVALID_FILE',
      `${label} is not accessible at "${filePath}": ${(err as Error).message}`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new FieldMergeError(
      'INVALID_FILE',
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
      throw new FieldMergeError(
        'INVALID_FILE',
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
    `.bp-merge-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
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

function normalizeGrantValidity(result: GrantValidityCheckResult): { valid: boolean; reason?: string } {
  if (typeof result === 'boolean') {
    return { valid: result, reason: result ? undefined : 'Grant check returned false' };
  }
  return result;
}

function deduplicateSelectors(selectors: FieldMergeCellSelector[]): FieldMergeCellSelector[] {
  const seen = new Set<string>();
  const out: FieldMergeCellSelector[] = [];
  for (const s of selectors) {
    const visitId = s.visitId.trim();
    const companyId = s.companyId.trim();
    const field = s.field.trim();
    const key = makeCellResolutionKey(visitId, companyId, field);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ visitId, companyId, field });
  }
  return out;
}

function computeScopeSignature(selectors: FieldMergeCellSelector[]): string {
  const normalized = deduplicateSelectors(selectors)
    .map((s) => makeCellResolutionKey(s.visitId, s.companyId, s.field))
    .sort();
  return canonicalStringDigest(normalized);
}

function indexRowsByIdentity(rows: SpreadsheetRow[]): Map<string, SpreadsheetRow> {
  const map = new Map<string, SpreadsheetRow>();
  for (const row of rows) {
    map.set(makeRowIdentityKey(row.visitId, row.companyId), row);
  }
  return map;
}

interface ParsedDecisionTarget {
  decisionId: string;
  summary: string;
  visitId: string;
  companyId: string;
  field: string;
  decisionValue: string;
}

function parseDecisionTarget(
  raw: FieldMergeActiveDecision | HumanDecisionRecord,
  now: number,
): ParsedDecisionTarget | null {
  if (raw.status === 'retracted' || raw.status === 'conflict') return null;
  if (raw.provenance && raw.provenance !== 'human_verified') return null;
  if (raw.status && !ACTIVE_CONFIRMED_DECISION_STATUSES.has(raw.status)) return null;
  if (typeof raw.expiresAt === 'number' && raw.expiresAt <= now) return null;
  if (raw.supersededBy) return null;

  const value = typeof raw.value === 'string' ? raw.value : undefined;
  if (value === undefined) return null;

  const d = raw as FieldMergeActiveDecision;
  if (d.visitId && d.companyId && d.field) {
    return {
      decisionId: d.decisionId,
      summary: d.summary,
      visitId: d.visitId,
      companyId: d.companyId,
      field: d.field,
      decisionValue: value,
    };
  }

  // Parse `objectId` ("V17:company-a" or "V17/company-a") + `targetObject` ("arrivalTime")
  // OR combined `targetObject` / `objectId` ("V17:company-a:arrivalTime" or "V17:company-a.arrivalTime").
  const combined = d.objectId || d.targetObject || '';
  if (d.objectId && (d.field || d.targetObject)) {
    const idParts = d.objectId.split(/[:/]/).map((p) => p.trim()).filter(Boolean);
    const fieldName = (d.field || d.targetObject || '').trim();
    if (idParts.length === 2 && fieldName && !fieldName.includes(':') && !fieldName.includes('/')) {
      return {
        decisionId: d.decisionId,
        summary: d.summary,
        visitId: idParts[0]!,
        companyId: idParts[1]!,
        field: fieldName,
        decisionValue: value,
      };
    }
  }

  if (combined) {
    const dotSplit = combined.split('.');
    if (dotSplit.length === 2) {
      const idParts = dotSplit[0]!.split(/[:/]/).map((p) => p.trim()).filter(Boolean);
      const fieldName = dotSplit[1]!.trim();
      if (idParts.length === 2 && fieldName) {
        return {
          decisionId: d.decisionId,
          summary: d.summary,
          visitId: idParts[0]!,
          companyId: idParts[1]!,
          field: fieldName,
          decisionValue: value,
        };
      }
    }
    const triple = combined.split(/[:/]/).map((p) => p.trim()).filter(Boolean);
    if (triple.length === 3) {
      return {
        decisionId: d.decisionId,
        summary: d.summary,
        visitId: triple[0]!,
        companyId: triple[1]!,
        field: triple[2]!,
        decisionValue: value,
      };
    }
  }

  return null;
}

function buildOutputWorkbookPayload(
  targetParsed: SpreadsheetParseOk,
  mergedRows: SpreadsheetRow[],
  outputMapping?: TemplateColumnMapping,
): {
  sheetName: string;
  headers: string[];
  rows: Array<Record<string, string>>;
  mapping?: TemplateColumnMapping;
  canonicalHeaders: string[];
} {
  const canonicalHeaders = [...targetParsed.canonicalHeaders];
  const headers = outputMapping
    ? canonicalHeaders.map((c) => outputMapping.canonicalToHeader[c] ?? c)
    : [...targetParsed.headers];

  // Populate row records keyed by canonical column name AND (when different) raw header name
  // so every `writeTemplateWorkbook` convention works seamlessly while keeping values-only strings.
  const rows: Array<Record<string, string>> = mergedRows.map((row) => {
    const rec: Record<string, string> = {};
    for (let i = 0; i < canonicalHeaders.length; i += 1) {
      const canonical = canonicalHeaders[i]!;
      const rawHeader = headers[i] ?? canonical;
      const val =
        canonical === 'visitId'
          ? row.visitId
          : canonical === 'companyId'
            ? row.companyId
            : (row.fields[canonical] ?? '');
      rec[canonical] = val;
      if (rawHeader !== canonical) {
        rec[rawHeader] = val;
      }
    }
    return rec;
  });

  return {
    sheetName: targetParsed.sheetName,
    headers,
    rows,
    ...(outputMapping ? { mapping: outputMapping } : {}),
    canonicalHeaders,
  };
}

function buildPreservedFieldsSummary(
  targetParsed: SpreadsheetParseOk,
  changingCellKeys: Set<string>,
): FieldMergePreviewPlan['preservedFieldsSummary'] {
  const summary: FieldMergePreviewPlan['preservedFieldsSummary'] = [];
  for (const row of targetParsed.rows) {
    for (const canonical of targetParsed.canonicalHeaders) {
      if (canonical === 'visitId' || canonical === 'companyId') continue;
      const cellKey = makeCellResolutionKey(row.visitId, row.companyId, canonical);
      if (changingCellKeys.has(cellKey)) continue;
      summary.push({
        visitId: row.visitId,
        companyId: row.companyId,
        field: canonical,
        value: row.fields[canonical] ?? '',
      });
    }
  }
  return summary;
}

function detectDecisionConflicts(
  prospectiveRows: SpreadsheetRow[],
  items: FieldMergeItemPlan[],
  activeDecisions: Array<FieldMergeActiveDecision | HumanDecisionRecord> | undefined,
  now: number,
): FieldMergeDecisionConflict[] {
  if (!activeDecisions || activeDecisions.length === 0) return [];

  const rowsById = indexRowsByIdentity(prospectiveRows);
  const itemsByCell = new Map<string, FieldMergeItemPlan>();
  for (const item of items) {
    itemsByCell.set(makeCellResolutionKey(item.visitId, item.companyId, item.field), item);
  }

  const conflicts: FieldMergeDecisionConflict[] = [];
  const seen = new Set<string>();

  for (const rawDecision of activeDecisions) {
    const target = parseDecisionTarget(rawDecision, now);
    if (!target) continue;

    const row = rowsById.get(makeRowIdentityKey(target.visitId, target.companyId));
    if (!row) continue;

    const cellKey = makeCellResolutionKey(target.visitId, target.companyId, target.field);
    const mergeItem = itemsByCell.get(cellKey);
    const resultingValue = row.fields[target.field] ?? '';

    // Check both the prospective resulting value AND (if unresolved conflict) the incoming source value.
    const candidateIncoming =
      resultingValue !== target.decisionValue
        ? resultingValue
        : mergeItem && mergeItem.outcome === 'hold_conflict' && mergeItem.sourceValue !== target.decisionValue
          ? mergeItem.sourceValue
          : null;

    if (candidateIncoming !== null && candidateIncoming !== target.decisionValue) {
      const dedupeKey = `${target.decisionId}|${cellKey}|${candidateIncoming}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      conflicts.push({
        decisionId: target.decisionId,
        summary: target.summary,
        visitId: target.visitId,
        companyId: target.companyId,
        field: target.field,
        decisionValue: target.decisionValue,
        incomingValue: candidateIncoming,
        message: `与已确认人类决定冲突（${target.summary}）：对象 ${target.visitId}/${target.companyId} 的字段 ${target.field} 决定为 "${target.decisionValue}"，合并后结果为 "${candidateIncoming}"。仅指出差异，未自动改回。`,
      });
    }
  }

  return conflicts;
}

function buildSelectedObjectsFromItems(items: FieldMergeItemPlan[]): OperationSelectedObjectRef[] {
  const byObject = new Map<string, { visitId: string; companyId: string; fields: Set<string> }>();
  for (const item of items) {
    const key = makeRowIdentityKey(item.visitId, item.companyId);
    let entry = byObject.get(key);
    if (!entry) {
      entry = { visitId: item.visitId, companyId: item.companyId, fields: new Set() };
      byObject.set(key, entry);
    }
    entry.fields.add(item.field);
  }
  return Array.from(byObject.values()).map((e) => ({
    visitId: e.visitId,
    companyId: e.companyId,
    fields: Array.from(e.fields),
  }));
}

export class FieldMergeEngine {
  private readonly spreadsheetAdapter?: FieldMergeSpreadsheetAdapter;
  private readonly now: () => number;

  constructor(opts: FieldMergeEngineOptions = {}) {
    this.spreadsheetAdapter = opts.spreadsheetAdapter ?? DEFAULT_FIELD_MERGE_SPREADSHEET_ADAPTER;
    this.now = opts.now ?? (() => Date.now());
  }

  private requireAdapter(): FieldMergeSpreadsheetAdapter {
    if (!this.spreadsheetAdapter) {
      throw new FieldMergeError(
        'MISSING_ADAPTER',
        'FieldMergeEngine requires a spreadsheetAdapter (parseWorkbook / writeWorkbook)',
      );
    }
    return this.spreadsheetAdapter;
  }

  /**
   * Freezes B (base), O (target), and T (source) privately, validates identity & schema,
   * runs 4-branch field-level 3-way comparison strictly by `(visitId, companyId)` + canonical
   * column name, checks active human decision conflicts without mutating values, and builds a
   * private candidate draft only when all items are clean or explicitly resolved.
   */
  planFieldCherryPick(input: PlanFieldCherryPickInput): FieldMergePlan {
    const adapter = this.requireAdapter();
    const ts = this.now();
    const mergeId =
      sanitizeTrajectoryText(input.mergeId, 96) ||
      `merge_${ts.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

    const safeStagingRoot = assertPersistentNonCachePath(
      input.privateStagingDir,
      'field-merge privateStagingDir',
    );
    ensurePrivateUserDir(safeStagingRoot);
    const mergeStagingDir = ensurePrivateUserDir(path.join(safeStagingRoot, mergeId));

    const resolvedBase = path.resolve(input.baseFilePath);
    const resolvedTarget = path.resolve(input.targetFilePath);
    const resolvedSource = path.resolve(input.sourceFilePath);

    assertRegularNonSymlinkFile(resolvedBase, 'baseFilePath');
    assertRegularNonSymlinkFile(resolvedTarget, 'targetFilePath');
    assertRegularNonSymlinkFile(resolvedSource, 'sourceFilePath');

    // Step 1: Freeze B, O, T bytes + SHA-256 into private staging directory.
    const baseBytes = fs.readFileSync(resolvedBase);
    const targetBytes = fs.readFileSync(resolvedTarget);
    const sourceBytes = fs.readFileSync(resolvedSource);

    const baseDigest = sha256Buffer(baseBytes);
    const targetDigest = sha256Buffer(targetBytes);
    const sourceDigest = sha256Buffer(sourceBytes);

    const frozenBasePath = path.join(mergeStagingDir, 'frozen-base.xlsx');
    const frozenTargetPath = path.join(mergeStagingDir, 'frozen-target.xlsx');
    const frozenSourcePath = path.join(mergeStagingDir, 'frozen-source.xlsx');

    writeFileAtomicSync(frozenBasePath, baseBytes, { mode: 0o600, privateDirCheck: true });
    writeFileAtomicSync(frozenTargetPath, targetBytes, { mode: 0o600, privateDirCheck: true });
    writeFileAtomicSync(frozenSourcePath, sourceBytes, { mode: 0o600, privateDirCheck: true });

    const selectors = deduplicateSelectors(input.selectedCells);
    const selectedScopeSignature = computeScopeSignature(selectors);

    // Step 2: Parse all three frozen workbooks; any hazard immediately halts at needs_identification.
    const baseParse = adapter.parseWorkbook(frozenBasePath, {
      ...(input.baseMapping ? { mapping: input.baseMapping } : {}),
      ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
    });
    const targetParse = adapter.parseWorkbook(frozenTargetPath, {
      ...(input.targetMapping ? { mapping: input.targetMapping } : {}),
      ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
    });
    const sourceParse = adapter.parseWorkbook(frozenSourcePath, {
      ...(input.sourceMapping ? { mapping: input.sourceMapping } : {}),
      ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
    });

    if (
      baseParse.status !== 'ok' ||
      targetParse.status !== 'ok' ||
      sourceParse.status !== 'ok'
    ) {
      const hazards = new Set<SpreadsheetHazardCode>();
      const hazardDetails: string[] = [];
      const collect = (label: string, res: SpreadsheetParseResult) => {
        if (res.status === 'needs_identification') {
          for (const r of res.reasons) hazards.add(r);
          for (const d of res.details) hazardDetails.push(`[${label}] ${d}`);
        }
      };
      collect('base', baseParse);
      collect('target', targetParse);
      collect('source', sourceParse);

      const items: FieldMergeItemPlan[] = selectors.map((sel) => ({
        visitId: sel.visitId,
        companyId: sel.companyId,
        field: sel.field,
        baseValue: '',
        targetValue: '',
        sourceValue: '',
        outcome: 'needs_identification',
        reason: `工作簿校验停在待辨认：${Array.from(hazards).join(', ')}`,
      }));

      return {
        mergeId,
        baseDigest,
        targetDigest,
        sourceDigest,
        targetFilePath: resolvedTarget,
        sourceFilePath: resolvedSource,
        status: 'needs_identification',
        items,
        preservedFieldsSummary: [],
        decisionConflicts: [],
        hazards: Array.from(hazards),
        hazardDetails,
        createdAt: ts,
        frozenBasePath,
        frozenTargetPath,
        frozenSourcePath,
        privateStagingDir: mergeStagingDir,
        ...(input.baseMapping ? { baseMapping: input.baseMapping } : {}),
        ...(input.targetMapping ? { targetMapping: input.targetMapping } : {}),
        ...(input.sourceMapping ? { sourceMapping: input.sourceMapping } : {}),
        ...(input.outputMapping ? { outputMapping: input.outputMapping } : {}),
        ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
        selectedScopeSignature,
      };
    }

    // Check outputMapping coverage if switching templates (e.g. V1 -> V2): unmapped target columns stop at needs_identification.
    if (input.outputMapping) {
      const missingInOutput = targetParse.canonicalHeaders.filter(
        (c) => !input.outputMapping!.canonicalToHeader[c],
      );
      if (missingInOutput.length > 0) {
        return {
          mergeId,
          baseDigest,
          targetDigest,
          sourceDigest,
          targetFilePath: resolvedTarget,
          sourceFilePath: resolvedSource,
          status: 'needs_identification',
          items: selectors.map((sel) => ({
            visitId: sel.visitId,
            companyId: sel.companyId,
            field: sel.field,
            baseValue: '',
            targetValue: '',
            sourceValue: '',
            outcome: 'needs_identification',
            reason: `输出模板缺少规范列映射：${missingInOutput.join(', ')}`,
          })),
          preservedFieldsSummary: [],
          decisionConflicts: [],
          hazards: ['unmapped_column_change'],
          hazardDetails: [`Output template "${input.outputMapping.templateId}" lacks canonical columns: ${missingInOutput.join(', ')}`],
          createdAt: ts,
          frozenBasePath,
          frozenTargetPath,
          frozenSourcePath,
          privateStagingDir: mergeStagingDir,
          targetSheetName: targetParse.sheetName,
          ...(input.baseMapping ? { baseMapping: input.baseMapping } : {}),
          ...(input.targetMapping ? { targetMapping: input.targetMapping } : {}),
          ...(input.sourceMapping ? { sourceMapping: input.sourceMapping } : {}),
          outputMapping: input.outputMapping,
          ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
          selectedScopeSignature,
        };
      }
    }

    const baseRowsById = indexRowsByIdentity(baseParse.rows);
    const targetRowsById = indexRowsByIdentity(targetParse.rows);
    const sourceRowsById = indexRowsByIdentity(sourceParse.rows);

    const baseHeaderSet = new Set(baseParse.canonicalHeaders);
    const targetHeaderSet = new Set(targetParse.canonicalHeaders);
    const sourceHeaderSet = new Set(sourceParse.canonicalHeaders);

    const items: FieldMergeItemPlan[] = [];
    const extraHazards = new Set<SpreadsheetHazardCode>();
    const extraHazardDetails: string[] = [];

    // Step 3 & 4: Strictly address by (visitId, companyId) + canonical column name; 4-branch comparison.
    for (const sel of selectors) {
      if (!sel.visitId || !sel.companyId || !sel.field) {
        extraHazards.add('missing_identity_columns');
        extraHazardDetails.push('Selected cell is missing visitId, companyId, or field');
        items.push({
          visitId: sel.visitId,
          companyId: sel.companyId,
          field: sel.field,
          baseValue: '',
          targetValue: '',
          sourceValue: '',
          outcome: 'needs_identification',
          reason: '选中单元格缺少完整对象身份或字段名',
        });
        continue;
      }

      if (sel.field === 'visitId' || sel.field === 'companyId') {
        extraHazards.add('missing_identity_columns');
        extraHazardDetails.push(`Refusing to cherry-pick identity key column "${sel.field}"`);
        items.push({
          visitId: sel.visitId,
          companyId: sel.companyId,
          field: sel.field,
          baseValue: '',
          targetValue: '',
          sourceValue: '',
          outcome: 'needs_identification',
          reason: '身份主键列（visitId / companyId）不可作为普通字段合并',
        });
        continue;
      }

      if (
        !baseHeaderSet.has(sel.field) ||
        !targetHeaderSet.has(sel.field) ||
        !sourceHeaderSet.has(sel.field)
      ) {
        extraHazards.add('unmapped_column_change');
        extraHazardDetails.push(
          `Canonical field "${sel.field}" is missing from one of base/target/source`,
        );
        items.push({
          visitId: sel.visitId,
          companyId: sel.companyId,
          field: sel.field,
          baseValue: '',
          targetValue: '',
          sourceValue: '',
          outcome: 'needs_identification',
          reason: `规范字段 "${sel.field}" 在三方中未完全映射`,
        });
        continue;
      }

      const rowKey = makeRowIdentityKey(sel.visitId, sel.companyId);
      const baseRow = baseRowsById.get(rowKey);
      const targetRow = targetRowsById.get(rowKey);
      const sourceRow = sourceRowsById.get(rowKey);

      if (!baseRow || !targetRow || !sourceRow) {
        extraHazards.add('missing_identity_columns');
        const missingParties = [
          !baseRow ? 'base' : null,
          !targetRow ? 'target' : null,
          !sourceRow ? 'source' : null,
        ].filter(Boolean);
        extraHazardDetails.push(
          `Object ${sel.visitId}/${sel.companyId} missing from ${missingParties.join(', ')}`,
        );
        items.push({
          visitId: sel.visitId,
          companyId: sel.companyId,
          field: sel.field,
          baseValue: baseRow?.fields[sel.field] ?? '',
          targetValue: targetRow?.fields[sel.field] ?? '',
          sourceValue: sourceRow?.fields[sel.field] ?? '',
          outcome: 'needs_identification',
          reason: `对象 ${sel.visitId}/${sel.companyId} 在 ${missingParties.join(' / ')} 中缺失，无法区分缺项与删除`,
        });
        continue;
      }

      const baseValue = baseRow.fields[sel.field] ?? '';
      const targetValue = targetRow.fields[sel.field] ?? '';
      const sourceValue = sourceRow.fields[sel.field] ?? '';

      let outcome: FieldMergeCellOutcome;
      let chosenValue: string | undefined;
      let reason: string;

      if (targetValue === sourceValue) {
        outcome = 'skip_already_equal';
        chosenValue = targetValue;
        reason = '目标与来源已是相同值，无需变更';
      } else if (sourceValue === baseValue) {
        outcome = 'skip_unchanged';
        chosenValue = targetValue;
        reason = '来源相对共同基线未改动，保留目标当前值';
      } else if (targetValue === baseValue) {
        outcome = 'clean_apply';
        chosenValue = sourceValue;
        reason = '仅来源相对基线改动，可安全带回';
      } else {
        outcome = 'hold_conflict';
        const resKey = makeCellResolutionKey(sel.visitId, sel.companyId, sel.field);
        const explicitResolution = input.conflictResolutions?.[resKey];
        if (explicitResolution) {
          chosenValue =
            explicitResolution.choice === 'keep_target'
              ? targetValue
              : explicitResolution.choice === 'take_source'
                ? sourceValue
                : explicitResolution.customValue;
          reason = `双方均已改动，已按人工明确选择（${explicitResolution.choice}）生成私有候选`;
        } else {
          reason = '目标与来源相对共同基线均已改成不同值，留在私有比较区待人工选择';
        }
      }

      items.push({
        visitId: sel.visitId,
        companyId: sel.companyId,
        field: sel.field,
        baseValue,
        targetValue,
        sourceValue,
        outcome,
        ...(chosenValue !== undefined ? { chosenValue } : {}),
        reason,
      });
    }

    const hasNeedsIdentification = items.some((i) => i.outcome === 'needs_identification');
    if (hasNeedsIdentification) {
      return {
        mergeId,
        baseDigest,
        targetDigest,
        sourceDigest,
        targetFilePath: resolvedTarget,
        sourceFilePath: resolvedSource,
        status: 'needs_identification',
        items,
        preservedFieldsSummary: [],
        decisionConflicts: [],
        hazards: Array.from(extraHazards),
        hazardDetails: extraHazardDetails,
        createdAt: ts,
        frozenBasePath,
        frozenTargetPath,
        frozenSourcePath,
        privateStagingDir: mergeStagingDir,
        targetSheetName: targetParse.sheetName,
        ...(input.baseMapping ? { baseMapping: input.baseMapping } : {}),
        ...(input.targetMapping ? { targetMapping: input.targetMapping } : {}),
        ...(input.sourceMapping ? { sourceMapping: input.sourceMapping } : {}),
        ...(input.outputMapping ? { outputMapping: input.outputMapping } : {}),
        ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
        selectedScopeSignature,
      };
    }

    // Compute prospective merged rows (never mutating targetParse.rows in-place).
    const prospectiveRows: SpreadsheetRow[] = targetParse.rows.map((row) => ({
      visitId: row.visitId,
      companyId: row.companyId,
      fields: { ...row.fields },
      originalRowNumber: row.originalRowNumber,
    }));
    const prospectiveById = indexRowsByIdentity(prospectiveRows);
    const changingCellKeys = new Set<string>();

    for (const item of items) {
      if (item.chosenValue !== undefined && item.chosenValue !== item.targetValue) {
        const row = prospectiveById.get(makeRowIdentityKey(item.visitId, item.companyId));
        if (row) {
          row.fields[item.field] = item.chosenValue;
          changingCellKeys.add(makeCellResolutionKey(item.visitId, item.companyId, item.field));
        }
      }
    }

    const preservedFieldsSummary = buildPreservedFieldsSummary(targetParse, changingCellKeys);
    const decisionConflicts = detectDecisionConflicts(
      prospectiveRows,
      items,
      input.activeDecisions,
      ts,
    );

    const hasUnresolvedConflict = items.some(
      (i) => i.outcome === 'hold_conflict' && i.chosenValue === undefined,
    );

    if (hasUnresolvedConflict) {
      // Conflict stays strictly inside private comparison area; NO publishable draft, NO shared write.
      return {
        mergeId,
        baseDigest,
        targetDigest,
        sourceDigest,
        targetFilePath: resolvedTarget,
        sourceFilePath: resolvedSource,
        status: 'hold_conflict',
        items,
        preservedFieldsSummary,
        decisionConflicts,
        createdAt: ts,
        frozenBasePath,
        frozenTargetPath,
        frozenSourcePath,
        privateStagingDir: mergeStagingDir,
        targetSheetName: targetParse.sheetName,
        ...(input.baseMapping ? { baseMapping: input.baseMapping } : {}),
        ...(input.targetMapping ? { targetMapping: input.targetMapping } : {}),
        ...(input.sourceMapping ? { sourceMapping: input.sourceMapping } : {}),
        ...(input.outputMapping ? { outputMapping: input.outputMapping } : {}),
        ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
        selectedScopeSignature,
      };
    }

    const templateSwitchRequested =
      Boolean(input.outputMapping) &&
      input.outputMapping!.templateId !== input.targetMapping?.templateId;

    if (changingCellKeys.size === 0 && !templateSwitchRequested) {
      return {
        mergeId,
        baseDigest,
        targetDigest,
        sourceDigest,
        targetFilePath: resolvedTarget,
        sourceFilePath: resolvedSource,
        status: 'no_op',
        items,
        preservedFieldsSummary,
        decisionConflicts,
        createdAt: ts,
        frozenBasePath,
        frozenTargetPath,
        frozenSourcePath,
        privateStagingDir: mergeStagingDir,
        targetSheetName: targetParse.sheetName,
        ...(input.baseMapping ? { baseMapping: input.baseMapping } : {}),
        ...(input.targetMapping ? { targetMapping: input.targetMapping } : {}),
        ...(input.sourceMapping ? { sourceMapping: input.sourceMapping } : {}),
        ...(input.outputMapping ? { outputMapping: input.outputMapping } : {}),
        ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
        selectedScopeSignature,
      };
    }

    // Step 5: Build private candidate draft inside app-private persistent staging directory.
    const privateDraftPath = path.join(mergeStagingDir, 'candidate-draft.xlsx');
    const effectiveOutputMapping = input.outputMapping ?? input.targetMapping;
    const writeInput = buildOutputWorkbookPayload(
      targetParse,
      prospectiveRows,
      effectiveOutputMapping,
    );
    const written = adapter.writeWorkbook(privateDraftPath, {
      sheetName: writeInput.sheetName,
      headers: writeInput.headers,
      rows: writeInput.rows,
      ...(writeInput.mapping ? { mapping: writeInput.mapping } : {}),
    });
    if (typeof process.getuid === 'function') {
      try {
        fs.chmodSync(privateDraftPath, 0o600);
      } catch {}
    }

    // Self-verify private draft immediately so preview reflects exact writeable workbook bytes.
    this.verifyWorkbookMatchesExpectation(
      privateDraftPath,
      effectiveOutputMapping,
      input.strictMapping,
      items,
      preservedFieldsSummary,
      targetParse.rows.length,
    );

    const candidateDraftDigest = sha256Buffer(fs.readFileSync(privateDraftPath));
    if (written.fileSha256 && written.fileSha256 !== candidateDraftDigest) {
      throw new FieldMergeError(
        'READBACK_VERIFICATION_FAILED',
        `Private draft digest mismatch (adapter reported ${written.fileSha256}, actual ${candidateDraftDigest})`,
      );
    }

    return {
      mergeId,
      baseDigest,
      targetDigest,
      sourceDigest,
      targetFilePath: resolvedTarget,
      sourceFilePath: resolvedSource,
      privateDraftPath,
      status: 'ready_to_approve',
      items,
      preservedFieldsSummary,
      decisionConflicts,
      createdAt: ts,
      frozenBasePath,
      frozenTargetPath,
      frozenSourcePath,
      privateStagingDir: mergeStagingDir,
      candidateDraftDigest,
      targetSheetName: targetParse.sheetName,
      ...(input.baseMapping ? { baseMapping: input.baseMapping } : {}),
      ...(input.targetMapping ? { targetMapping: input.targetMapping } : {}),
      ...(input.sourceMapping ? { sourceMapping: input.sourceMapping } : {}),
      ...(input.outputMapping ? { outputMapping: input.outputMapping } : {}),
      ...(input.strictMapping !== undefined ? { strictMapping: input.strictMapping } : {}),
      selectedScopeSignature,
    };
  }

  /**
   * Commits an approved field cherry-pick plan through `DurableOperationLog` with pre-publish
   * live-digest & grant re-verification, atomic write, mandatory read-back validation of every
   * modified and preserved field, and idempotent no-op handling on repeat cherry-picks.
   */
  commitFieldCherryPick(input: CommitFieldCherryPickInput): CommitFieldCherryPickResult {
    const adapter = this.requireAdapter();
    let activePlan = input.plan;

    // 1. Refuse needs_identification immediately.
    if (activePlan.status === 'needs_identification') {
      return {
        status: 'rejected_needs_identification',
        appliedItems: [],
        preservedCount: activePlan.preservedFieldsSummary.length,
        decisionConflicts: activePlan.decisionConflicts,
        readbackVerified: false,
        reason: '合并计划处于待辨认状态，保留双方原件，拒绝写入',
      };
    }

    // 2. Verify approved scope matches plan scope when provided.
    if (input.approvedSelection) {
      const approvedSig = computeScopeSignature(input.approvedSelection);
      if (approvedSig !== activePlan.selectedScopeSignature) {
        return {
          status: 'rejected_scope_mismatch',
          appliedItems: [],
          preservedCount: activePlan.preservedFieldsSummary.length,
          decisionConflicts: activePlan.decisionConflicts,
          readbackVerified: false,
          reason: '批准的单元格范围与预览计划不一致，已作废本次批准',
        };
      }
    }

    // 3. Verify grant validity before touching anything.
    const initialGrant = normalizeGrantValidity(
      input.verifyGrantValid(input.approvalGrantGeneration),
    );
    if (!initialGrant.valid) {
      return {
        status: 'rejected_grant_invalid',
        appliedItems: [],
        preservedCount: activePlan.preservedFieldsSummary.length,
        decisionConflicts: activePlan.decisionConflicts,
        readbackVerified: false,
        reason: `授权校验未通过，已作废本次批准：${initialGrant.reason ?? 'invalid grant'}`,
      };
    }

    // 4. Reject if target is locked in DurableOperationLog.
    if (input.operationLog.isTargetLocked(activePlan.targetFilePath)) {
      return {
        status: 'rejected_target_locked',
        appliedItems: [],
        preservedCount: activePlan.preservedFieldsSummary.length,
        decisionConflicts: activePlan.decisionConflicts,
        readbackVerified: false,
        reason: '目标文件在持久操作日志中处于待人工核对锁定状态，拒绝写入',
      };
    }

    // 5. Handle hold_conflict: require explicit human resolution for EVERY conflict item.
    if (activePlan.status === 'hold_conflict') {
      const unresolved = activePlan.items.filter((item) => {
        if (item.outcome !== 'hold_conflict') return false;
        const key = makeCellResolutionKey(item.visitId, item.companyId, item.field);
        return !input.conflictResolutions?.[key];
      });
      if (unresolved.length > 0) {
        return {
          status: 'rejected_unresolved_conflict',
          appliedItems: [],
          preservedCount: activePlan.preservedFieldsSummary.length,
          decisionConflicts: activePlan.decisionConflicts,
          readbackVerified: false,
          reason: `尚有 ${unresolved.length} 项字段冲突未获人工选择，冲突留在私有比较区，不推进目标、不写入采纳记录`,
        };
      }

      // Materialize resolved draft strictly from the frozen snapshots anchored by this plan.
      const resolvedPlan = this.planFieldCherryPick({
        mergeId: `${activePlan.mergeId}_resolved`,
        baseFilePath: activePlan.frozenBasePath,
        targetFilePath: activePlan.frozenTargetPath,
        sourceFilePath: activePlan.frozenSourcePath,
        selectedCells: activePlan.items.map((i) => ({
          visitId: i.visitId,
          companyId: i.companyId,
          field: i.field,
        })),
        baseMapping: activePlan.baseMapping,
        targetMapping: activePlan.targetMapping,
        sourceMapping: activePlan.sourceMapping,
        outputMapping: activePlan.outputMapping,
        strictMapping: activePlan.strictMapping,
        privateStagingDir: path.dirname(activePlan.privateStagingDir),
        conflictResolutions: input.conflictResolutions,
      });

      activePlan = {
        ...resolvedPlan,
        mergeId: activePlan.mergeId,
        targetFilePath: activePlan.targetFilePath,
        sourceFilePath: activePlan.sourceFilePath,
        baseDigest: activePlan.baseDigest,
        targetDigest: activePlan.targetDigest,
        sourceDigest: activePlan.sourceDigest,
        decisionConflicts: activePlan.decisionConflicts,
      };
    }

    // 6. Compute canonical txId and verify live target file state (handling idempotent replay vs stale drift).
    const appliedItems = activePlan.items.filter(
      (i) => i.chosenValue !== undefined && i.chosenValue !== i.targetValue,
    );
    const txId = `tx_cherrypick_${activePlan.mergeId.slice(0, 64)}_${canonicalStringDigest({
      baseDigest: activePlan.baseDigest,
      targetDigest: activePlan.targetDigest,
      sourceDigest: activePlan.sourceDigest,
      selectedScopeSignature: activePlan.selectedScopeSignature,
      candidateDraftDigest: activePlan.candidateDraftDigest ?? 'no_op',
    }).slice(0, 12)}`;

    const targetStat = assertRegularNonSymlinkFile(activePlan.targetFilePath, 'targetFilePath');
    const liveTargetDigest = sha256Buffer(fs.readFileSync(activePlan.targetFilePath));

    // Check idempotent replay of an already-reconciled commit of this exact plan.
    const existingIntent = input.operationLog.getIntent(txId);
    if (
      existingIntent &&
      existingIntent.status === 'reconciled' &&
      existingIntent.candidateValueDigest &&
      liveTargetDigest === existingIntent.candidateValueDigest
    ) {
      return {
        status: 'no_op',
        txId,
        mergedTargetDigest: liveTargetDigest,
        appliedItems: [],
        preservedCount: activePlan.preservedFieldsSummary.length,
        decisionConflicts: activePlan.decisionConflicts,
        readbackVerified: true,
        alreadyApplied: true,
        reason: '该变化已采纳，二次带回为空操作，不重复写入采纳记录',
      };
    }

    // Reject stale approval immediately if target file drifted after preview (e.g. Save As / concurrent edit).
    if (liveTargetDigest !== activePlan.targetDigest) {
      return {
        status: 'rejected_stale_target',
        appliedItems: [],
        preservedCount: activePlan.preservedFieldsSummary.length,
        decisionConflicts: activePlan.decisionConflicts,
        readbackVerified: false,
        reason: `预览后目标文件已变动（预期 ${activePlan.targetDigest.slice(0, 12)}，当前 ${liveTargetDigest.slice(0, 12)}），已作废批准并拒绝写入，请刷新比较`,
      };
    }

    // 7. No-op plan (target already equals source or source unchanged vs base): zero writes, zero decision churn.
    if (activePlan.status === 'no_op' || !activePlan.privateDraftPath || !activePlan.candidateDraftDigest) {
      return {
        status: 'no_op',
        mergedTargetDigest: liveTargetDigest,
        appliedItems: [],
        preservedCount: activePlan.preservedFieldsSummary.length,
        decisionConflicts: activePlan.decisionConflicts,
        readbackVerified: true,
        reason: '选中字段无需变更，空操作完成',
      };
    }

    // 8. Verify private candidate draft integrity before persisting intent.
    assertRegularNonSymlinkFile(activePlan.privateDraftPath, 'privateDraftPath');
    const draftBytes = fs.readFileSync(activePlan.privateDraftPath);
    const actualDraftDigest = sha256Buffer(draftBytes);
    if (actualDraftDigest !== activePlan.candidateDraftDigest) {
      throw new FieldMergeError(
        'INVALID_PLAN',
        `Private candidate draft digest mismatch before commit (expected ${activePlan.candidateDraftDigest}, got ${actualDraftDigest})`,
      );
    }

    const firstApplied = appliedItems[0] ?? activePlan.items[0];
    const objectId = firstApplied
      ? `${firstApplied.visitId}:${firstApplied.companyId}`
      : path.basename(activePlan.targetFilePath);
    const decisionId = `dec_cherrypick_${txId.slice(-12)}`;
    const appliedSummaryParts = appliedItems.map(
      (i) => `${i.visitId}/${i.companyId}.${i.field} -> ${i.chosenValue}`,
    );
    const decisionPayload: FieldMergeDecisionPayload = {
      decisionId,
      source: 'human_cherrypick',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_task',
      branchId: sanitizeTrajectoryText(input.branchId, 96) || 'main',
      ...(input.taskId ? { taskId: sanitizeTrajectoryText(input.taskId, 96) } : {}),
      objectId,
      ...(firstApplied ? { targetObject: firstApplied.field, value: firstApplied.chosenValue } : {}),
      summary:
        appliedSummaryParts.length > 0
          ? `局部带回：${appliedSummaryParts.join('；')}`
          : `模板迁移并保留字段（${path.basename(activePlan.targetFilePath)}）`,
      reason:
        sanitizeTrajectoryText(input.reason, 400) ||
        `人工审核预览后确认字段级局部带回（approvedAt=${input.approvedAt}）`,
      ...(input.expectedWorkspaceRevision !== undefined
        ? { workspaceRevision: input.expectedWorkspaceRevision }
        : {}),
      evidence: `field_cherrypick txId=${txId} base=${activePlan.baseDigest.slice(0, 12)} target=${activePlan.targetDigest.slice(0, 12)} source=${activePlan.sourceDigest.slice(0, 12)}`,
    };

    // 9. Guardrail 1: Persist durable operation intent BEFORE any side effect on target file.
    input.operationLog.recordIntent({
      txId,
      kind: 'field_cherrypick',
      sourceRef: activePlan.sourceFilePath,
      targetRef: activePlan.targetFilePath,
      baselineDigest: activePlan.baseDigest,
      selectedObjects: buildSelectedObjectsFromItems(activePlan.items),
      expectedWorkspaceRevision: input.expectedWorkspaceRevision,
      expectedGrantGeneration: input.approvalGrantGeneration,
      oldValueDigest: activePlan.targetDigest,
      candidateValueDigest: actualDraftDigest,
      candidatePath: activePlan.privateDraftPath,
      decisionRef: decisionPayload.decisionId,
      viewsToBackfill: ['human_decisions'],
      evidence: `mergeId=${activePlan.mergeId} approvedAt=${input.approvedAt}`,
    });

    input.crashHook?.('after_intent_saved');
    input.beforePrePublishRecheck?.();

    // 10. Pre-publish recheck immediately before atomic write: grant + real-time target SHA-256!
    const finalGrant = normalizeGrantValidity(
      input.verifyGrantValid(input.approvalGrantGeneration),
    );
    if (!finalGrant.valid) {
      input.operationLog.markCancelled(
        txId,
        `Grant invalidated during pre-publish recheck: ${finalGrant.reason ?? 'invalid grant'}`,
      );
      return {
        status: 'rejected_grant_invalid',
        txId,
        appliedItems: [],
        preservedCount: activePlan.preservedFieldsSummary.length,
        decisionConflicts: activePlan.decisionConflicts,
        readbackVerified: false,
        reason: `发布前复核授权失效，已取消写入：${finalGrant.reason ?? 'invalid grant'}`,
      };
    }

    assertRegularNonSymlinkFile(activePlan.targetFilePath, 'targetFilePath');
    const liveDigestAtPublish = sha256Buffer(fs.readFileSync(activePlan.targetFilePath));
    if (liveDigestAtPublish !== activePlan.targetDigest) {
      input.operationLog.markCancelled(
        txId,
        `Target file drifted right before publish (expected ${activePlan.targetDigest}, observed ${liveDigestAtPublish})`,
      );
      return {
        status: 'rejected_stale_target',
        txId,
        appliedItems: [],
        preservedCount: activePlan.preservedFieldsSummary.length,
        decisionConflicts: activePlan.decisionConflicts,
        readbackVerified: false,
        reason: '发布前复核发现目标文件已发生并发变更，已作废批准并取消写入',
      };
    }

    // 11. Atomic publish to target file.
    input.operationLog.markPublishing(txId);
    const targetMode = (targetStat.mode & 0o777) || 0o644;
    writeFileAtomicSync(activePlan.targetFilePath, draftBytes, {
      mode: targetMode,
      privateDirCheck: false,
    });

    // 12. Mandatory full read-back verification (digest + every modified & preserved field).
    const readbackBytes = fs.readFileSync(activePlan.targetFilePath);
    const readbackDigest = sha256Buffer(readbackBytes);
    if (readbackDigest !== actualDraftDigest) {
      input.operationLog.markIndeterminateLocked(
        txId,
        `Read-back SHA-256 mismatch after cherry-pick publish (expected ${actualDraftDigest}, got ${readbackDigest})`,
      );
      throw new FieldMergeError(
        'READBACK_VERIFICATION_FAILED',
        `Target file read-back SHA-256 mismatch after publish`,
      );
    }

    const effectiveOutputMapping = activePlan.outputMapping ?? activePlan.targetMapping;
    const frozenTargetParsed = adapter.parseWorkbook(activePlan.frozenTargetPath, {
      ...(activePlan.targetMapping ? { mapping: activePlan.targetMapping } : {}),
      ...(activePlan.strictMapping !== undefined ? { strictMapping: activePlan.strictMapping } : {}),
    });
    const expectedRowCount = frozenTargetParsed.status === 'ok' ? frozenTargetParsed.rows.length : undefined;

    try {
      this.verifyWorkbookMatchesExpectation(
        activePlan.targetFilePath,
        effectiveOutputMapping,
        activePlan.strictMapping,
        activePlan.items,
        activePlan.preservedFieldsSummary,
        expectedRowCount,
      );
    } catch (err) {
      input.operationLog.markIndeterminateLocked(
        txId,
        `Read-back cell verification failed: ${(err as Error).message}`,
      );
      throw err;
    }

    input.operationLog.markPublished(
      txId,
      `readbackVerified=true sha256=${readbackDigest} applied=${appliedItems.length} preserved=${activePlan.preservedFieldsSummary.length}`,
    );

    input.crashHook?.('after_publish_before_decision');

    // 13. Record explicit `human_cherrypick` decision and reconcile operation log.
    let effectiveDecisionId = decisionPayload.decisionId;
    if (input.recordHumanDecision) {
      const saved = input.recordHumanDecision(decisionPayload);
      if (saved?.decisionId) {
        effectiveDecisionId = saved.decisionId;
      }
      input.operationLog.markViewBackfilled(txId, 'human_decisions');
    } else if (!input.deferDecisionBackfill) {
      input.operationLog.markViewBackfilled(txId, 'human_decisions');
    }

    input.crashHook?.('after_decision_before_reconcile');

    if (!input.deferDecisionBackfill) {
      input.operationLog.markReconciled(
        txId,
        `mergeId=${activePlan.mergeId} decisionId=${effectiveDecisionId}`,
      );
    }

    return {
      status: 'committed',
      txId,
      mergedTargetDigest: readbackDigest,
      appliedItems,
      preservedCount: activePlan.preservedFieldsSummary.length,
      decisionPayload: {
        ...decisionPayload,
        decisionId: effectiveDecisionId,
      },
      decisionConflicts: activePlan.decisionConflicts,
      readbackVerified: true,
    };
  }

  private verifyWorkbookMatchesExpectation(
    filePath: string,
    mapping: TemplateColumnMapping | undefined,
    strictMapping: boolean | undefined,
    items: FieldMergeItemPlan[],
    preservedFieldsSummary: FieldMergePreviewPlan['preservedFieldsSummary'],
    expectedRowCount?: number,
  ): void {
    const adapter = this.requireAdapter();
    const parsed = adapter.parseWorkbook(filePath, {
      ...(mapping ? { mapping } : {}),
      ...(strictMapping !== undefined ? { strictMapping } : {}),
    });
    if (parsed.status !== 'ok') {
      throw new FieldMergeError(
        'READBACK_VERIFICATION_FAILED',
        `Workbook read-back returned needs_identification: ${parsed.reasons.join(', ')}`,
      );
    }
    if (expectedRowCount !== undefined && parsed.rows.length !== expectedRowCount) {
      throw new FieldMergeError(
        'READBACK_VERIFICATION_FAILED',
        `Workbook read-back row count mismatch (expected ${expectedRowCount}, got ${parsed.rows.length})`,
      );
    }

    const rowsById = indexRowsByIdentity(parsed.rows);

    for (const item of items) {
      if (item.chosenValue === undefined) continue;
      const row = rowsById.get(makeRowIdentityKey(item.visitId, item.companyId));
      if (!row) {
        throw new FieldMergeError(
          'READBACK_VERIFICATION_FAILED',
          `Read-back missing modified object ${item.visitId}/${item.companyId}`,
        );
      }
      const actual = row.fields[item.field] ?? '';
      if (actual !== item.chosenValue) {
        throw new FieldMergeError(
          'READBACK_VERIFICATION_FAILED',
          `Read-back mismatch on modified cell ${item.visitId}/${item.companyId}.${item.field}: expected "${item.chosenValue}", got "${actual}"`,
        );
      }
    }

    for (const preserved of preservedFieldsSummary) {
      const row = rowsById.get(makeRowIdentityKey(preserved.visitId, preserved.companyId));
      if (!row) {
        throw new FieldMergeError(
          'READBACK_VERIFICATION_FAILED',
          `Read-back missing preserved object ${preserved.visitId}/${preserved.companyId}`,
        );
      }
      const actual = row.fields[preserved.field] ?? '';
      if (actual !== preserved.value) {
        throw new FieldMergeError(
          'READBACK_VERIFICATION_FAILED',
          `Read-back mismatch on preserved cell ${preserved.visitId}/${preserved.companyId}.${preserved.field}: expected "${preserved.value}", got "${actual}"`,
        );
      }
    }
  }
}
