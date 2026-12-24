/**
 * Stage 7 · Layer 2 Structured Multi-Node Diff & Deterministic Merge Helpers.
 *
 * Strictly zero external npm dependencies (pure TypeScript + Node built-ins + `@batonpass/protocol`
 * + `./spreadsheet-template.js`).
 *
 * Provides three high-reliability deterministic helpers consumed by `MultiNodeMergeOrchestrator`
 * and the Process Tree visual merge checkbox UI:
 * 1. `extractXlsxMultiNodeCellDiffs` (+ `applyXlsxMultiNodeCellMerge`):
 *    Computes every `(visitId, companyId, field)` cell differing from LCA Base across N >= 2 nodes
 *    so the UI can render a zero-manual-entry cell checkbox & conflict picker table.
 * 2. `planJsonKeyMultiMerge` + `applyJsonKeyMultiMerge`:
 *    Top-level & dot-path key 3-way multi-node merge for JSON files with conflict holding
 *    (`hold_conflict`), deletion awareness, and natural-language key preference binding.
 * 3. `planMarkdownSectionMultiMerge` + `applyMarkdownSectionMultiMerge`:
 *    ATX heading (`# / ## / ###`) section-level multi-node 3-way merge that tracks fenced code
 *    blocks (` ``` ` / `~~~`), avoids false blank-line boundary conflicts, and losslessly preserves
 *    unmodified sections.
 */

import crypto from 'node:crypto';
import type {
  FieldMergeItemPlan,
  SpreadsheetHazardCode,
  SpreadsheetParseOk,
  SpreadsheetParseResult,
  SpreadsheetRow,
  StructuredSectionMergeItem,
  TemplateColumnMapping,
} from '@batonpass/protocol';
import {
  DEFAULT_VISIT_TEMPLATE_V2,
  buildTemplateWorkbookBuffer,
  parseTemplateWorkbook,
  writeTemplateWorkbook,
} from './spreadsheet-template.js';

// ---------------------------------------------------------------------------
// Shared Types & Utilities
// ---------------------------------------------------------------------------

export interface StructuredNodeTextInput {
  nodeId: string;
  alias?: string;
  text: string;
}

export type StructuredNodeTextsArg = StructuredNodeTextInput[] | Record<string, string>;

export interface NormalizedNodeEntry<T> {
  nodeId: string;
  alias: string;
  value: T;
}

function defaultAliasForIndex(index: number): string {
  // A..Z, then N27..
  if (index >= 0 && index < 26) {
    return String.fromCharCode(65 + index);
  }
  return `N${index + 1}`;
}

function normalizeNodeTexts(arg: StructuredNodeTextsArg): NormalizedNodeEntry<string>[] {
  if (Array.isArray(arg)) {
    return arg.map((item, idx) => ({
      nodeId: item.nodeId,
      alias: item.alias && item.alias.trim() ? item.alias.trim() : defaultAliasForIndex(idx),
      value: item.text,
    }));
  }
  return Object.entries(arg).map(([nodeId, text], idx) => ({
    nodeId,
    alias: defaultAliasForIndex(idx),
    value: text,
  }));
}

function resolvePreferredNodeId(
  preferenceRef: string | undefined,
  nodes: ReadonlyArray<{ nodeId: string; alias: string }>,
): { nodeId: string; alias: string } | undefined {
  if (!preferenceRef) return undefined;
  const trimmed = preferenceRef.trim();
  if (!trimmed) return undefined;
  // Exact nodeId match first
  const byId = nodes.find((n) => n.nodeId === trimmed);
  if (byId) return byId;
  // Case-insensitive alias match (e.g. "A", "a", "节点A" -> "A")
  const upper = trimmed.toUpperCase();
  const byAlias = nodes.find((n) => n.alias.toUpperCase() === upper);
  if (byAlias) return byAlias;
  return undefined;
}

// ---------------------------------------------------------------------------
// 1. XLSX Multi-Node Cell Diff & Merge Helpers
// ---------------------------------------------------------------------------

export interface XlsxNodeFileInput {
  nodeId: string;
  alias: string;
  filePath: string;
  /** Optional per-node template mapping (supports V1 <-> V2 template switches across nodes). */
  mapping?: TemplateColumnMapping;
}

export interface XlsxCellResolutionChoice {
  nodeId?: string;
  customValue?: string;
}

export interface ExtractXlsxMultiNodeCellDiffsInput {
  /** LCA Base `.xlsx` path; omit or pass null when the file did not exist in Base. */
  baseFilePath?: string | null;
  baseMapping?: TemplateColumnMapping;
  nodeFiles: XlsxNodeFileInput[];
  /** Shared template mapping applied when a node does not specify its own mapping. */
  mapping?: TemplateColumnMapping;
  strictMapping?: boolean;
  /**
   * Natural-language or programmatic preference map:
   * keys may be exact `${visitId}::${companyId}::${field}`, canonical column name (`walkingSegment`),
   * or raw header label (`步行路线段`), mapping to a `nodeId` or `alias` (`A`/`B`).
   */
  preferredNodeByField?: Record<string, string>;
  /** Explicit per-cell overrides keyed by `${visitId}::${companyId}::${field}`. */
  explicitChoices?: Record<string, XlsxCellResolutionChoice>;
  /** Optional parser override for testing / dependency injection. */
  parseWorkbook?: (
    filePath: string,
    opts?: { mapping?: TemplateColumnMapping; strictMapping?: boolean },
  ) => SpreadsheetParseResult;
}

export interface XlsxMultiNodeCellDiff {
  /** Stable composite key `${visitId}::${companyId}::${field}`. */
  cellKey: string;
  visitId: string;
  companyId: string;
  companyName?: string;
  field: string;
  headerLabel: string;
  baseValue: string;
  /** nodeId -> cell value. */
  nodeValues: Record<string, string>;
  /** alias -> cell value (for compact UI tables). */
  aliasValues: Record<string, string>;
  changedByNodeIds: string[];
  changedByAliases: string[];
  outcome: 'clean_apply' | 'hold_conflict' | 'skip_unchanged';
  chosenNodeId?: string;
  chosenAlias?: string;
  chosenValue?: string;
  reason: string;
}

export interface XlsxMultiNodeDiffOk {
  status: 'ok';
  sheetName: string;
  /** Raw headers observed in Base (or first node when Base absent). */
  baseHeaders: string[];
  /** Union of canonical columns across Base and all nodes in stable order. */
  canonicalHeaders: string[];
  /** Every `(visitId, companyId, field)` cell that differs from Base (or across nodes when Base absent). */
  changedCells: XlsxMultiNodeCellDiff[];
  /** Protocol-ready `StructuredSectionMergeItem[]` (`kind: 'xlsx_cell'`). */
  structuredItems: StructuredSectionMergeItem[];
  /** Protocol-ready `FieldMergeItemPlan[]` aligned with `MultiNodeFilePlanItem.xlsxCellPlans`. */
  fieldMergePlans: FieldMergeItemPlan[];
  unchangedCellCount: number;
  conflictCount: number;
  identityKeys: Array<{ visitId: string; companyId: string; companyName?: string }>;
  nodeOrder: Array<{ nodeId: string; alias: string }>;
  baseFileSha256?: string;
  nodeFileSha256s: Record<string, string>;
  /** Internal base rows snapshot for deterministic `applyXlsxMultiNodeCellMerge`. */
  baseRows: SpreadsheetRow[];
  /** Map of canonical column -> observed header label (for writing / UI). */
  headerLabelByCanonical: Record<string, string>;
}

export interface XlsxMultiNodeDiffNeedsIdentification {
  status: 'needs_identification';
  reasons: SpreadsheetHazardCode[];
  details: string[];
  failedSources: Array<{
    source: 'base' | string;
    alias?: string;
    filePath: string;
    reasons: SpreadsheetHazardCode[];
    details: string[];
  }>;
  preserveBoth: true;
}

export type XlsxMultiNodeDiffResult =
  | XlsxMultiNodeDiffOk
  | XlsxMultiNodeDiffNeedsIdentification;

export interface ApplyXlsxMultiNodeCellMergeInput {
  diff: XlsxMultiNodeDiffResult;
  /** Optional checkbox subset of `cellKey`s to apply; omitted means apply all changed cells. */
  selectedCellKeys?: string[];
  /** Explicit conflict resolutions / overrides keyed by `cellKey`. */
  resolutions?: Record<string, XlsxCellResolutionChoice>;
  /** Optional target file path; if set, writes atomically to disk. */
  outputFilePath?: string;
  /** Optional output template mapping (defaults to preserving Base headers). */
  outputMapping?: TemplateColumnMapping;
  sheetName?: string;
}

export type ApplyXlsxMultiNodeCellMergeResult =
  | {
      status: 'ok';
      buffer: Buffer;
      fileSha256: string;
      byteLength: number;
      rows: Array<Record<string, string>>;
      headers: string[];
      appliedCellKeys: string[];
      preservedCellCount: number;
    }
  | {
      status: 'conflict_hold';
      unresolvedCellKeys: string[];
      details: string[];
    }
  | {
      status: 'needs_identification';
      reasons: SpreadsheetHazardCode[];
      details: string[];
      preserveBoth: true;
    };

function makeIdentityComposite(visitId: string, companyId: string): string {
  return `${visitId}\u0000${companyId}`;
}

export function makeXlsxCellKey(visitId: string, companyId: string, field: string): string {
  return `${visitId}::${companyId}::${field}`;
}

function parseWorkbookSmart(
  parser: (
    filePath: string,
    opts?: { mapping?: TemplateColumnMapping; strictMapping?: boolean },
  ) => SpreadsheetParseResult,
  filePath: string,
  explicitMapping: TemplateColumnMapping | undefined,
  strictMapping: boolean | undefined,
): SpreadsheetParseResult {
  if (explicitMapping || strictMapping === true) {
    return parser(filePath, {
      ...(explicitMapping ? { mapping: explicitMapping } : {}),
      ...(strictMapping !== undefined ? { strictMapping } : {}),
    });
  }
  const initial = parser(filePath);
  if (initial.status === 'ok') return initial;
  // When no explicit mapping was supplied and the only hazard is missing English identity
  // columns, transparently check built-in Template V2 (strict Chinese header mapping).
  if (
    initial.reasons.length === 1 &&
    initial.reasons[0] === 'missing_identity_columns'
  ) {
    const v2Attempt = parser(filePath, {
      mapping: DEFAULT_VISIT_TEMPLATE_V2,
      strictMapping: true,
    });
    if (v2Attempt.status === 'ok') {
      return v2Attempt;
    }
  }
  return initial;
}

function resolveXlsxPreference(
  cellKey: string,
  field: string,
  headerLabel: string,
  preferredNodeByField: Record<string, string> | undefined,
  nodes: ReadonlyArray<{ nodeId: string; alias: string }>,
): { nodeId: string; alias: string; matchedKey: string } | undefined {
  if (!preferredNodeByField) return undefined;

  const candidates = [cellKey, field, headerLabel];
  for (const cand of candidates) {
    if (Object.prototype.hasOwnProperty.call(preferredNodeByField, cand)) {
      const resolved = resolvePreferredNodeId(preferredNodeByField[cand], nodes);
      if (resolved) return { ...resolved, matchedKey: cand };
    }
  }

  // Case-insensitive fallback on canonical field or header label
  const fieldLower = field.toLowerCase();
  const labelLower = headerLabel.toLowerCase();
  for (const [prefKey, prefTarget] of Object.entries(preferredNodeByField)) {
    const pkLower = prefKey.trim().toLowerCase();
    if (pkLower === fieldLower || pkLower === labelLower) {
      const resolved = resolvePreferredNodeId(prefTarget, nodes);
      if (resolved) return { ...resolved, matchedKey: prefKey };
    }
  }
  return undefined;
}

export function extractXlsxMultiNodeCellDiffs(
  input: ExtractXlsxMultiNodeCellDiffsInput,
): XlsxMultiNodeDiffResult {
  const parser = input.parseWorkbook ?? parseTemplateWorkbook;
  const failedSources: XlsxMultiNodeDiffNeedsIdentification['failedSources'] = [];
  const reasonSet = new Set<SpreadsheetHazardCode>();
  const allDetails: string[] = [];

  const recordFailure = (
    source: 'base' | string,
    alias: string | undefined,
    filePath: string,
    res: Extract<SpreadsheetParseResult, { status: 'needs_identification' }>,
  ): void => {
    failedSources.push({
      source,
      ...(alias ? { alias } : {}),
      filePath,
      reasons: res.reasons,
      details: res.details,
    });
    for (const r of res.reasons) reasonSet.add(r);
    for (const d of res.details) {
      allDetails.push(`[${alias ?? source}] ${d}`);
    }
  };

  let parsedBase: SpreadsheetParseOk | undefined;
  if (input.baseFilePath) {
    const baseRes = parseWorkbookSmart(
      parser,
      input.baseFilePath,
      input.baseMapping ?? input.mapping,
      input.strictMapping,
    );
    if (baseRes.status === 'needs_identification') {
      recordFailure('base', 'base', input.baseFilePath, baseRes);
    } else {
      parsedBase = baseRes;
    }
  }

  const parsedNodes: Array<{
    nodeId: string;
    alias: string;
    filePath: string;
    parsed: SpreadsheetParseOk;
    rowByKey: Map<string, SpreadsheetRow>;
  }> = [];

  for (let i = 0; i < input.nodeFiles.length; i++) {
    const nf = input.nodeFiles[i];
    if (!nf) continue;
    const alias = nf.alias.trim() || defaultAliasForIndex(i);
    const res = parseWorkbookSmart(
      parser,
      nf.filePath,
      nf.mapping ?? input.mapping,
      input.strictMapping,
    );
    if (res.status === 'needs_identification') {
      recordFailure(nf.nodeId, alias, nf.filePath, res);
    } else {
      const rowByKey = new Map<string, SpreadsheetRow>();
      for (const row of res.rows) {
        rowByKey.set(makeIdentityComposite(row.visitId, row.companyId), row);
      }
      parsedNodes.push({
        nodeId: nf.nodeId,
        alias,
        filePath: nf.filePath,
        parsed: res,
        rowByKey,
      });
    }
  }

  if (failedSources.length > 0) {
    return {
      status: 'needs_identification',
      reasons: Array.from(reasonSet),
      details: allDetails,
      failedSources,
      preserveBoth: true,
    };
  }

  const nodeOrder = parsedNodes.map((n) => ({ nodeId: n.nodeId, alias: n.alias }));
  const nodeFileSha256s: Record<string, string> = {};
  for (const n of parsedNodes) {
    nodeFileSha256s[n.nodeId] = n.parsed.fileSha256;
  }

  const baseRowByKey = new Map<string, SpreadsheetRow>();
  if (parsedBase) {
    for (const row of parsedBase.rows) {
      baseRowByKey.set(makeIdentityComposite(row.visitId, row.companyId), row);
    }
  }

  // Build stable union of canonical columns and header display labels
  const canonicalHeaders: string[] = [];
  const seenCanonical = new Set<string>();
  const headerLabelByCanonical: Record<string, string> = {};

  const registerColumns = (parsed: SpreadsheetParseOk): void => {
    for (let i = 0; i < parsed.canonicalHeaders.length; i++) {
      const canonical = parsed.canonicalHeaders[i];
      const raw = parsed.headers[i];
      if (!canonical) continue;
      if (!seenCanonical.has(canonical)) {
        seenCanonical.add(canonical);
        canonicalHeaders.push(canonical);
      }
      if (!headerLabelByCanonical[canonical] && raw) {
        headerLabelByCanonical[canonical] = raw;
      }
    }
  };

  if (parsedBase) registerColumns(parsedBase);
  for (const n of parsedNodes) registerColumns(n.parsed);

  // Build stable union of identity keys (base order first, then added rows in node order)
  const identityKeyList: Array<{ visitId: string; companyId: string; companyName?: string }> = [];
  const seenIdentity = new Set<string>();
  const registerRowIdentity = (row: SpreadsheetRow): void => {
    const composite = makeIdentityComposite(row.visitId, row.companyId);
    if (!seenIdentity.has(composite)) {
      seenIdentity.add(composite);
      const companyName = row.fields.companyName?.trim() || undefined;
      identityKeyList.push({
        visitId: row.visitId,
        companyId: row.companyId,
        ...(companyName ? { companyName } : {}),
      });
    } else {
      // Backfill companyName if previously missing
      const existing = identityKeyList.find(
        (k) => k.visitId === row.visitId && k.companyId === row.companyId,
      );
      if (existing && !existing.companyName && row.fields.companyName?.trim()) {
        existing.companyName = row.fields.companyName.trim();
      }
    }
  };

  if (parsedBase) {
    for (const row of parsedBase.rows) registerRowIdentity(row);
  }
  for (const n of parsedNodes) {
    for (const row of n.parsed.rows) registerRowIdentity(row);
  }

  const mutableFields = canonicalHeaders.filter((c) => c !== 'visitId' && c !== 'companyId');
  const changedCells: XlsxMultiNodeCellDiff[] = [];
  const structuredItems: StructuredSectionMergeItem[] = [];
  const fieldMergePlans: FieldMergeItemPlan[] = [];
  let unchangedCellCount = 0;
  let conflictCount = 0;

  for (const identity of identityKeyList) {
    const composite = makeIdentityComposite(identity.visitId, identity.companyId);
    const baseRow = baseRowByKey.get(composite);

    for (const field of mutableFields) {
      const baseValue = baseRow ? (baseRow.fields[field] ?? '') : '';
      const nodeValues: Record<string, string> = {};
      const aliasValues: Record<string, string> = {};
      const changedNodes: Array<{ nodeId: string; alias: string; value: string }> = [];

      for (const n of parsedNodes) {
        const nRow = n.rowByKey.get(composite);
        const val = nRow ? (nRow.fields[field] ?? '') : '';
        nodeValues[n.nodeId] = val;
        aliasValues[n.alias] = val;
        if (val !== baseValue) {
          changedNodes.push({ nodeId: n.nodeId, alias: n.alias, value: val });
        }
      }

      if (changedNodes.length === 0) {
        unchangedCellCount += 1;
        continue;
      }

      const cellKey = makeXlsxCellKey(identity.visitId, identity.companyId, field);
      const headerLabel = headerLabelByCanonical[field] ?? field;
      const explicitChoice = input.explicitChoices?.[cellKey];
      const preference = resolveXlsxPreference(
        cellKey,
        field,
        headerLabel,
        input.preferredNodeByField,
        nodeOrder,
      );

      let outcome: 'clean_apply' | 'hold_conflict' | 'skip_unchanged';
      let chosenNodeId: string | undefined;
      let chosenAlias: string | undefined;
      let chosenValue: string | undefined;
      let reason: string;

      if (explicitChoice && explicitChoice.customValue !== undefined) {
        outcome = 'clean_apply';
        chosenValue = explicitChoice.customValue;
        reason = 'Applied explicit custom cell value';
      } else if (explicitChoice?.nodeId) {
        const chosen = resolvePreferredNodeId(explicitChoice.nodeId, nodeOrder);
        if (chosen) {
          outcome = 'clean_apply';
          chosenNodeId = chosen.nodeId;
          chosenAlias = chosen.alias;
          chosenValue = nodeValues[chosen.nodeId] ?? '';
          reason = `Selected explicit choice from node ${chosen.alias}`;
        } else {
          outcome = 'hold_conflict';
          reason = `Explicit choice node "${explicitChoice.nodeId}" not found`;
        }
      } else if (preference) {
        outcome = 'clean_apply';
        chosenNodeId = preference.nodeId;
        chosenAlias = preference.alias;
        chosenValue = nodeValues[preference.nodeId] ?? '';
        reason = `Preferred node ${preference.alias} for "${preference.matchedKey}"`;
      } else {
        const uniqueValues = new Set(changedNodes.map((c) => c.value));
        if (uniqueValues.size === 1) {
          const winner = changedNodes[0]!;
          outcome = 'clean_apply';
          chosenNodeId = winner.nodeId;
          chosenAlias = winner.alias;
          chosenValue = winner.value;
          reason =
            changedNodes.length === 1
              ? `Only node ${winner.alias} modified "${field}"`
              : `Nodes ${changedNodes.map((c) => c.alias).join(', ')} converged on the same value`;
        } else {
          outcome = 'hold_conflict';
          reason = `Conflicting edits on "${field}" across nodes ${changedNodes
            .map((c) => `${c.alias}="${c.value}"`)
            .join(' vs ')}`;
        }
      }

      if (outcome === 'hold_conflict') {
        conflictCount += 1;
      }

      const diffEntry: XlsxMultiNodeCellDiff = {
        cellKey,
        visitId: identity.visitId,
        companyId: identity.companyId,
        ...(identity.companyName ? { companyName: identity.companyName } : {}),
        field,
        headerLabel,
        baseValue,
        nodeValues,
        aliasValues,
        changedByNodeIds: changedNodes.map((c) => c.nodeId),
        changedByAliases: changedNodes.map((c) => c.alias),
        outcome,
        ...(chosenNodeId ? { chosenNodeId } : {}),
        ...(chosenAlias ? { chosenAlias } : {}),
        ...(chosenValue !== undefined ? { chosenValue } : {}),
        reason,
      };
      changedCells.push(diffEntry);

      structuredItems.push({
        sectionKey: cellKey,
        kind: 'xlsx_cell',
        baseValue,
        nodeValues,
        ...(chosenNodeId ? { chosenNodeId } : {}),
        ...(chosenValue !== undefined ? { chosenValue } : {}),
        outcome,
        reason,
      });

      const firstNode = parsedNodes[0];
      const targetVal = firstNode ? (nodeValues[firstNode.nodeId] ?? baseValue) : baseValue;
      const sourceVal =
        chosenValue !== undefined
          ? chosenValue
          : (changedNodes.find((c) => c.nodeId !== firstNode?.nodeId)?.value ??
            changedNodes[0]?.value ??
            baseValue);

      fieldMergePlans.push({
        visitId: identity.visitId,
        companyId: identity.companyId,
        field,
        baseValue,
        targetValue: targetVal,
        sourceValue: sourceVal,
        outcome,
        ...(chosenValue !== undefined ? { chosenValue } : {}),
        reason,
      });
    }
  }

  const primaryParsed = parsedBase ?? parsedNodes[0]?.parsed;
  return {
    status: 'ok',
    sheetName: primaryParsed?.sheetName ?? 'Sheet1',
    baseHeaders: primaryParsed ? [...primaryParsed.headers] : [...canonicalHeaders],
    canonicalHeaders,
    changedCells,
    structuredItems,
    fieldMergePlans,
    unchangedCellCount,
    conflictCount,
    identityKeys: identityKeyList,
    nodeOrder,
    ...(parsedBase ? { baseFileSha256: parsedBase.fileSha256 } : {}),
    nodeFileSha256s,
    baseRows: parsedBase ? parsedBase.rows.map((r) => ({ ...r, fields: { ...r.fields } })) : [],
    headerLabelByCanonical,
  };
}

export function applyXlsxMultiNodeCellMerge(
  input: ApplyXlsxMultiNodeCellMergeInput,
): ApplyXlsxMultiNodeCellMergeResult {
  if (input.diff.status === 'needs_identification') {
    return {
      status: 'needs_identification',
      reasons: input.diff.reasons,
      details: input.diff.details,
      preserveBoth: true,
    };
  }

  const diff = input.diff;
  const selectedSet = input.selectedCellKeys ? new Set(input.selectedCellKeys) : undefined;
  const unresolvedCellKeys: string[] = [];
  const unresolvedDetails: string[] = [];

  // Map identity composite -> mutable field record initialized from Base
  const mergedRowMap = new Map<string, Record<string, string>>();
  const baseRowByComposite = new Map<string, SpreadsheetRow>();
  for (const baseRow of diff.baseRows) {
    baseRowByComposite.set(makeIdentityComposite(baseRow.visitId, baseRow.companyId), baseRow);
  }

  for (const identity of diff.identityKeys) {
    const composite = makeIdentityComposite(identity.visitId, identity.companyId);
    const baseRow = baseRowByComposite.get(composite);
    const record: Record<string, string> = {};
    for (const col of diff.canonicalHeaders) {
      if (col === 'visitId') {
        record.visitId = identity.visitId;
      } else if (col === 'companyId') {
        record.companyId = identity.companyId;
      } else {
        record[col] = baseRow ? (baseRow.fields[col] ?? '') : '';
      }
    }
    mergedRowMap.set(composite, record);
  }

  const appliedCellKeys: string[] = [];
  let preservedCellCount = diff.unchangedCellCount;

  for (const cell of diff.changedCells) {
    if (selectedSet && !selectedSet.has(cell.cellKey)) {
      preservedCellCount += 1;
      continue;
    }

    const resolution = input.resolutions?.[cell.cellKey];
    let finalValue: string | undefined;

    if (resolution && resolution.customValue !== undefined) {
      finalValue = resolution.customValue;
    } else if (resolution?.nodeId) {
      const resolvedNode = resolvePreferredNodeId(resolution.nodeId, diff.nodeOrder);
      if (!resolvedNode) {
        unresolvedCellKeys.push(cell.cellKey);
        unresolvedDetails.push(
          `Resolution node "${resolution.nodeId}" for ${cell.cellKey} does not exist`,
        );
        continue;
      }
      finalValue = cell.nodeValues[resolvedNode.nodeId] ?? '';
    } else if (cell.outcome === 'clean_apply' && cell.chosenValue !== undefined) {
      finalValue = cell.chosenValue;
    } else if (cell.outcome === 'hold_conflict') {
      unresolvedCellKeys.push(cell.cellKey);
      unresolvedDetails.push(cell.reason);
      continue;
    } else {
      preservedCellCount += 1;
      continue;
    }

    const composite = makeIdentityComposite(cell.visitId, cell.companyId);
    const rowRecord = mergedRowMap.get(composite);
    if (rowRecord) {
      rowRecord[cell.field] = finalValue;
      appliedCellKeys.push(cell.cellKey);
    }
  }

  if (unresolvedCellKeys.length > 0) {
    return {
      status: 'conflict_hold',
      unresolvedCellKeys,
      details: unresolvedDetails,
    };
  }

  // Drop brand-new rows that ended up completely empty because all of their cells were unchecked
  const finalRows: Array<Record<string, string>> = [];
  for (const identity of diff.identityKeys) {
    const composite = makeIdentityComposite(identity.visitId, identity.companyId);
    const rowRecord = mergedRowMap.get(composite);
    if (!rowRecord) continue;
    const existedInBase = baseRowByComposite.has(composite);
    if (!existedInBase) {
      const hasAnyPayload = diff.canonicalHeaders.some(
        (c) => c !== 'visitId' && c !== 'companyId' && (rowRecord[c] ?? '').trim() !== '',
      );
      if (!hasAnyPayload) continue;
    }
    finalRows.push(rowRecord);
  }

  // Determine headers to emit: use explicit outputMapping or preserve Base raw headers
  const outputHeaders = input.outputMapping
    ? diff.canonicalHeaders
    : diff.canonicalHeaders.map((c) => diff.headerLabelByCanonical[c] ?? c);

  // If no outputMapping is given and raw headers differ from canonical names (e.g. V2 Chinese headers),
  // construct a direct canonical->raw mapping so canonical keys in finalRows populate raw headers cleanly.
  const effectiveWriteMapping: TemplateColumnMapping | undefined =
    input.outputMapping ??
    (outputHeaders.some((h, idx) => h !== diff.canonicalHeaders[idx])
      ? {
          templateId: 'preserved-headers',
          headerToCanonical: Object.fromEntries(
            diff.canonicalHeaders.map((c) => [diff.headerLabelByCanonical[c] ?? c, c]),
          ),
          canonicalToHeader: Object.fromEntries(
            diff.canonicalHeaders.map((c) => [c, diff.headerLabelByCanonical[c] ?? c]),
          ),
          requiredCanonicalColumns: ['visitId', 'companyId'],
        }
      : undefined);

  const writeInput = {
    sheetName: input.sheetName ?? diff.sheetName,
    headers: diff.canonicalHeaders,
    rows: finalRows,
    ...(effectiveWriteMapping ? { mapping: effectiveWriteMapping } : {}),
  };

  const buffer = buildTemplateWorkbookBuffer(writeInput);
  if (input.outputFilePath) {
    const written = writeTemplateWorkbook(input.outputFilePath, writeInput);
    return {
      status: 'ok',
      buffer,
      fileSha256: written.fileSha256,
      byteLength: written.byteLength,
      rows: finalRows,
      headers: outputHeaders,
      appliedCellKeys,
      preservedCellCount,
    };
  }

  const fileSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    status: 'ok',
    buffer,
    fileSha256,
    byteLength: buffer.byteLength,
    rows: finalRows,
    headers: outputHeaders,
    appliedCellKeys,
    preservedCellCount,
  };
}

// ---------------------------------------------------------------------------
// 2. JSON Top-Level / Dot-Path Key Multi-Node Merge
// ---------------------------------------------------------------------------

export interface JsonResolutionChoice {
  nodeId?: string;
  customJsonValue?: unknown;
  deleteKey?: boolean;
}

export interface PlanJsonKeyMultiMergeInput {
  baseText?: string | null;
  nodeTexts: StructuredNodeTextsArg;
  /**
   * Optional key preference map (exact dot-path like `"theme.primary"` or ancestor key `"theme"`),
   * mapping to a `nodeId` or `alias` (`A`, `B`, ...).
   */
  preferredNodeByKey?: Record<string, string>;
  explicitChoices?: Record<string, JsonResolutionChoice>;
}

export interface JsonKeyMergeEntry {
  keyPath: string;
  segments: string[];
  basePresent: boolean;
  baseRawValue: unknown;
  baseSerialized: string;
  nodePresent: Record<string, boolean>;
  nodeRawValues: Record<string, unknown>;
  nodeSerialized: Record<string, string>;
  changedByNodeIds: string[];
  outcome: 'clean_apply' | 'hold_conflict' | 'skip_unchanged';
  chosenNodeId?: string;
  chosenPresent?: boolean;
  chosenRawValue?: unknown;
  chosenSerialized?: string;
  reason: string;
}

export interface JsonKeyMultiMergePlanOk {
  status: 'ok';
  rootIsPlainObject: boolean;
  items: StructuredSectionMergeItem[];
  entries: JsonKeyMergeEntry[];
  changedKeys: string[];
  conflictKeys: string[];
  conflictCount: number;
  unchangedCount: number;
  hasChanges: boolean;
  nodeOrder: Array<{ nodeId: string; alias: string }>;
  baseRoot: unknown;
}

export interface JsonKeyMultiMergePlanInvalid {
  status: 'invalid_json';
  failedSources: Array<{ source: string; alias?: string; error: string }>;
  details: string[];
}

export type JsonKeyMultiMergePlan = JsonKeyMultiMergePlanOk | JsonKeyMultiMergePlanInvalid;

export interface ApplyJsonKeyMultiMergeOptions {
  resolutions?: Record<string, JsonResolutionChoice>;
  /** Optional checkbox subset of keys to apply; omitted means apply all changed keys. */
  selectedKeys?: string[];
  indent?: number;
}

export type ApplyJsonKeyMultiMergeResult =
  | {
      status: 'ok';
      mergedValue: unknown;
      mergedText: string;
      appliedKeys: string[];
      preservedKeys: string[];
    }
  | {
      status: 'conflict_hold';
      unresolvedKeys: string[];
      details: string[];
    }
  | {
      status: 'invalid_json';
      details: string[];
    };

function isPlainJsonObject(val: unknown): val is Record<string, unknown> {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function stableJsonSerialize(val: unknown): string {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => stableJsonSerialize(item)).join(',')}]`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonSerialize(obj[k])}`).join(',')}}`;
}

function deepCloneJson<T>(val: T): T {
  if (val === undefined) return val;
  return JSON.parse(JSON.stringify(val)) as T;
}

function formatJsonKeyPath(segments: string[]): string {
  return segments.length === 0 ? '$' : segments.join('.');
}

function resolveJsonPreference(
  segments: string[],
  preferredNodeByKey: Record<string, string> | undefined,
  nodes: ReadonlyArray<{ nodeId: string; alias: string }>,
): { nodeId: string; alias: string; matchedKey: string } | undefined {
  if (!preferredNodeByKey) return undefined;
  // Most specific path first: a.b.c -> a.b -> a
  for (let len = segments.length; len >= 1; len--) {
    const candidate = segments.slice(0, len).join('.');
    if (Object.prototype.hasOwnProperty.call(preferredNodeByKey, candidate)) {
      const resolved = resolvePreferredNodeId(preferredNodeByKey[candidate], nodes);
      if (resolved) return { ...resolved, matchedKey: candidate };
    }
  }
  // Check root '$' preference if applicable
  if (Object.prototype.hasOwnProperty.call(preferredNodeByKey, '$')) {
    const resolved = resolvePreferredNodeId(preferredNodeByKey.$, nodes);
    if (resolved) return { ...resolved, matchedKey: '$' };
  }
  return undefined;
}

interface LeafSlot {
  segments: string[];
  basePresent: boolean;
  baseVal: unknown;
  nodePresent: Record<string, boolean>;
  nodeVals: Record<string, unknown>;
}

function collectJsonLeaves(
  segments: string[],
  basePresent: boolean,
  baseVal: unknown,
  nodePresence: Record<string, boolean>,
  nodeValues: Record<string, unknown>,
  nodeIds: string[],
  out: LeafSlot[],
): void {
  const presentVals: unknown[] = [];
  if (basePresent) presentVals.push(baseVal);
  for (const nid of nodeIds) {
    if (nodePresence[nid]) presentVals.push(nodeValues[nid]);
  }

  // Recurse ONLY when every present value is a plain object AND at least one has keys
  const allPresentArePlainObjects =
    presentVals.length > 0 && presentVals.every((v) => isPlainJsonObject(v));

  if (allPresentArePlainObjects) {
    // Collect child keys in stable deterministic order: Base keys first, then node keys in order
    const childKeys: string[] = [];
    const seenChild = new Set<string>();
    const addKeys = (obj: Record<string, unknown>): void => {
      for (const k of Object.keys(obj)) {
        if (!seenChild.has(k)) {
          seenChild.add(k);
          childKeys.push(k);
        }
      }
    };

    if (basePresent && isPlainJsonObject(baseVal)) addKeys(baseVal);
    for (const nid of nodeIds) {
      if (nodePresence[nid] && isPlainJsonObject(nodeValues[nid])) {
        addKeys(nodeValues[nid] as Record<string, unknown>);
      }
    }

    if (childKeys.length > 0) {
      for (const childKey of childKeys) {
        const childBaseObj =
          basePresent && isPlainJsonObject(baseVal) ? (baseVal as Record<string, unknown>) : undefined;
        const childBasePresent = Boolean(
          childBaseObj && Object.prototype.hasOwnProperty.call(childBaseObj, childKey),
        );
        const childBaseVal = childBasePresent ? childBaseObj?.[childKey] : undefined;

        const childNodePresent: Record<string, boolean> = {};
        const childNodeVals: Record<string, unknown> = {};
        for (const nid of nodeIds) {
          const nObj =
            nodePresence[nid] && isPlainJsonObject(nodeValues[nid])
              ? (nodeValues[nid] as Record<string, unknown>)
              : undefined;
          const present = Boolean(nObj && Object.prototype.hasOwnProperty.call(nObj, childKey));
          childNodePresent[nid] = present;
          childNodeVals[nid] = present ? nObj?.[childKey] : undefined;
        }

        collectJsonLeaves(
          [...segments, childKey],
          childBasePresent,
          childBaseVal,
          childNodePresent,
          childNodeVals,
          nodeIds,
          out,
        );
      }
      return;
    }
  }

  out.push({
    segments,
    basePresent,
    baseVal,
    nodePresent: nodePresence,
    nodeVals: nodeValues,
  });
}

export function planJsonKeyMultiMerge(input: PlanJsonKeyMultiMergeInput): JsonKeyMultiMergePlan {
  const normalizedNodes = normalizeNodeTexts(input.nodeTexts);
  const failedSources: JsonKeyMultiMergePlanInvalid['failedSources'] = [];

  let basePresent = false;
  let baseRoot: unknown = {};
  if (input.baseText !== undefined && input.baseText !== null && input.baseText.trim() !== '') {
    try {
      baseRoot = JSON.parse(input.baseText);
      basePresent = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failedSources.push({ source: 'base', alias: 'base', error: msg });
    }
  }

  const parsedNodeRoots: Record<string, unknown> = {};
  const parsedNodePresent: Record<string, boolean> = {};

  for (const node of normalizedNodes) {
    if (node.value.trim() === '') {
      parsedNodePresent[node.nodeId] = false;
      parsedNodeRoots[node.nodeId] = undefined;
      continue;
    }
    try {
      parsedNodeRoots[node.nodeId] = JSON.parse(node.value);
      parsedNodePresent[node.nodeId] = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failedSources.push({ source: node.nodeId, alias: node.alias, error: msg });
    }
  }

  if (failedSources.length > 0) {
    return {
      status: 'invalid_json',
      failedSources,
      details: failedSources.map((f) => `[${f.alias ?? f.source}] Invalid JSON: ${f.error}`),
    };
  }

  const nodeOrder = normalizedNodes.map((n) => ({ nodeId: n.nodeId, alias: n.alias }));
  const nodeIds = normalizedNodes.map((n) => n.nodeId);

  const presentRoots: unknown[] = [];
  if (basePresent) presentRoots.push(baseRoot);
  for (const nid of nodeIds) {
    if (parsedNodePresent[nid]) presentRoots.push(parsedNodeRoots[nid]);
  }
  const rootIsPlainObject =
    presentRoots.length === 0 || presentRoots.every((r) => isPlainJsonObject(r));

  const leaves: LeafSlot[] = [];
  collectJsonLeaves(
    [],
    basePresent,
    baseRoot,
    parsedNodePresent,
    parsedNodeRoots,
    nodeIds,
    leaves,
  );

  const entries: JsonKeyMergeEntry[] = [];
  const items: StructuredSectionMergeItem[] = [];
  const changedKeys: string[] = [];
  const conflictKeys: string[] = [];
  let unchangedCount = 0;

  for (const leaf of leaves) {
    const keyPath = formatJsonKeyPath(leaf.segments);
    const baseToken = leaf.basePresent ? `V:${stableJsonSerialize(leaf.baseVal)}` : 'MISSING';
    const baseSerialized = leaf.basePresent ? stableJsonSerialize(leaf.baseVal) : '';

    const nodeSerialized: Record<string, string> = {};
    const changedNodes: Array<{
      nodeId: string;
      alias: string;
      token: string;
      present: boolean;
      rawValue: unknown;
      serialized: string;
    }> = [];

    for (const n of nodeOrder) {
      const present = Boolean(leaf.nodePresent[n.nodeId]);
      const rawVal = leaf.nodeVals[n.nodeId];
      const serialized = present ? stableJsonSerialize(rawVal) : '';
      const token = present ? `V:${serialized}` : 'MISSING';
      nodeSerialized[n.nodeId] = serialized;
      if (token !== baseToken) {
        changedNodes.push({
          nodeId: n.nodeId,
          alias: n.alias,
          token,
          present,
          rawValue: rawVal,
          serialized,
        });
      }
    }

    let outcome: 'clean_apply' | 'hold_conflict' | 'skip_unchanged';
    let chosenNodeId: string | undefined;
    let chosenPresent: boolean | undefined;
    let chosenRawValue: unknown;
    let chosenSerialized: string | undefined;
    let reason: string;

    if (changedNodes.length === 0) {
      outcome = 'skip_unchanged';
      chosenPresent = leaf.basePresent;
      chosenRawValue = leaf.baseVal;
      chosenSerialized = baseSerialized;
      reason = 'Unchanged relative to Base';
      unchangedCount += 1;
    } else {
      changedKeys.push(keyPath);
      const explicit = input.explicitChoices?.[keyPath];
      const preference = resolveJsonPreference(leaf.segments, input.preferredNodeByKey, nodeOrder);

      if (explicit?.deleteKey) {
        outcome = 'clean_apply';
        chosenPresent = false;
        chosenRawValue = undefined;
        chosenSerialized = '';
        reason = 'Explicitly deleted key';
      } else if (explicit && Object.prototype.hasOwnProperty.call(explicit, 'customJsonValue')) {
        outcome = 'clean_apply';
        chosenPresent = true;
        chosenRawValue = explicit.customJsonValue;
        chosenSerialized = stableJsonSerialize(explicit.customJsonValue);
        reason = 'Applied explicit custom JSON value';
      } else if (explicit?.nodeId) {
        const chosen = resolvePreferredNodeId(explicit.nodeId, nodeOrder);
        if (chosen) {
          outcome = 'clean_apply';
          chosenNodeId = chosen.nodeId;
          chosenPresent = Boolean(leaf.nodePresent[chosen.nodeId]);
          chosenRawValue = leaf.nodeVals[chosen.nodeId];
          chosenSerialized = nodeSerialized[chosen.nodeId] ?? '';
          reason = `Selected explicit choice from node ${chosen.alias}`;
        } else {
          outcome = 'hold_conflict';
          reason = `Explicit choice node "${explicit.nodeId}" not found`;
        }
      } else if (preference) {
        outcome = 'clean_apply';
        chosenNodeId = preference.nodeId;
        chosenPresent = Boolean(leaf.nodePresent[preference.nodeId]);
        chosenRawValue = leaf.nodeVals[preference.nodeId];
        chosenSerialized = nodeSerialized[preference.nodeId] ?? '';
        reason = `Preferred node ${preference.alias} for key "${preference.matchedKey}"`;
      } else {
        const uniqueTokens = new Set(changedNodes.map((c) => c.token));
        if (uniqueTokens.size === 1) {
          const winner = changedNodes[0]!;
          outcome = 'clean_apply';
          chosenNodeId = winner.nodeId;
          chosenPresent = winner.present;
          chosenRawValue = winner.rawValue;
          chosenSerialized = winner.serialized;
          reason =
            changedNodes.length === 1
              ? `Only node ${winner.alias} modified "${keyPath}"`
              : `Nodes ${changedNodes.map((c) => c.alias).join(', ')} converged on the same value`;
        } else {
          outcome = 'hold_conflict';
          reason = `Conflicting JSON edits on "${keyPath}" across nodes ${changedNodes
            .map((c) => `${c.alias}=${c.present ? c.serialized : '<deleted>'}`)
            .join(' vs ')}`;
        }
      }

      if (outcome === 'hold_conflict') {
        conflictKeys.push(keyPath);
      }
    }

    entries.push({
      keyPath,
      segments: leaf.segments,
      basePresent: leaf.basePresent,
      baseRawValue: deepCloneJson(leaf.baseVal),
      baseSerialized,
      nodePresent: { ...leaf.nodePresent },
      nodeRawValues: Object.fromEntries(
        nodeIds.map((nid) => [nid, deepCloneJson(leaf.nodeVals[nid])]),
      ),
      nodeSerialized,
      changedByNodeIds: changedNodes.map((c) => c.nodeId),
      outcome,
      ...(chosenNodeId ? { chosenNodeId } : {}),
      ...(chosenPresent !== undefined ? { chosenPresent } : {}),
      ...(chosenPresent ? { chosenRawValue: deepCloneJson(chosenRawValue) } : {}),
      ...(chosenSerialized !== undefined ? { chosenSerialized } : {}),
      reason,
    });

    items.push({
      sectionKey: keyPath,
      kind: 'json_key',
      baseValue: baseSerialized,
      nodeValues: nodeSerialized,
      ...(chosenNodeId ? { chosenNodeId } : {}),
      ...(chosenSerialized !== undefined ? { chosenValue: chosenSerialized } : {}),
      outcome,
      reason,
    });
  }

  return {
    status: 'ok',
    rootIsPlainObject,
    items,
    entries,
    changedKeys,
    conflictKeys,
    conflictCount: conflictKeys.length,
    unchangedCount,
    hasChanges: changedKeys.length > 0,
    nodeOrder,
    baseRoot: deepCloneJson(baseRoot),
  };
}

function setNestedJsonValue(
  root: Record<string, unknown>,
  segments: string[],
  value: unknown,
): void {
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!seg) continue;
    const next = cursor[seg];
    if (!isPlainJsonObject(next)) {
      const created: Record<string, unknown> = {};
      cursor[seg] = created;
      cursor = created;
    } else {
      cursor = next;
    }
  }
  const leafKey = segments[segments.length - 1];
  if (leafKey !== undefined) {
    cursor[leafKey] = deepCloneJson(value);
  }
}

export function applyJsonKeyMultiMerge(
  plan: JsonKeyMultiMergePlan,
  opts?: ApplyJsonKeyMultiMergeOptions,
): ApplyJsonKeyMultiMergeResult {
  if (plan.status === 'invalid_json') {
    return {
      status: 'invalid_json',
      details: plan.details,
    };
  }

  const selectedSet = opts?.selectedKeys ? new Set(opts.selectedKeys) : undefined;
  const unresolvedKeys: string[] = [];
  const unresolvedDetails: string[] = [];

  const resolvedLeaves: Array<{
    entry: JsonKeyMergeEntry;
    present: boolean;
    value: unknown;
    applied: boolean;
  }> = [];

  for (const entry of plan.entries) {
    if (entry.outcome === 'skip_unchanged') {
      resolvedLeaves.push({
        entry,
        present: entry.basePresent,
        value: entry.baseRawValue,
        applied: false,
      });
      continue;
    }

    if (selectedSet && !selectedSet.has(entry.keyPath)) {
      resolvedLeaves.push({
        entry,
        present: entry.basePresent,
        value: entry.baseRawValue,
        applied: false,
      });
      continue;
    }

    const res = opts?.resolutions?.[entry.keyPath];
    if (res?.deleteKey) {
      resolvedLeaves.push({ entry, present: false, value: undefined, applied: true });
    } else if (res && Object.prototype.hasOwnProperty.call(res, 'customJsonValue')) {
      resolvedLeaves.push({
        entry,
        present: true,
        value: res.customJsonValue,
        applied: true,
      });
    } else if (res?.nodeId) {
      const chosen = resolvePreferredNodeId(res.nodeId, plan.nodeOrder);
      if (!chosen) {
        unresolvedKeys.push(entry.keyPath);
        unresolvedDetails.push(`Resolution node "${res.nodeId}" for "${entry.keyPath}" not found`);
        continue;
      }
      const present = Boolean(entry.nodePresent[chosen.nodeId]);
      resolvedLeaves.push({
        entry,
        present,
        value: entry.nodeRawValues[chosen.nodeId],
        applied: true,
      });
    } else if (entry.outcome === 'clean_apply') {
      resolvedLeaves.push({
        entry,
        present: Boolean(entry.chosenPresent),
        value: entry.chosenRawValue,
        applied: true,
      });
    } else {
      unresolvedKeys.push(entry.keyPath);
      unresolvedDetails.push(entry.reason);
    }
  }

  if (unresolvedKeys.length > 0) {
    return {
      status: 'conflict_hold',
      unresolvedKeys,
      details: unresolvedDetails,
    };
  }

  const appliedKeys = resolvedLeaves.filter((l) => l.applied).map((l) => l.entry.keyPath);
  const preservedKeys = resolvedLeaves.filter((l) => !l.applied).map((l) => l.entry.keyPath);
  const indent = opts?.indent ?? 2;

  // Non-plain-object root (e.g. root JSON array)
  if (!plan.rootIsPlainObject || (resolvedLeaves.length === 1 && resolvedLeaves[0]?.entry.segments.length === 0)) {
    const only = resolvedLeaves[0];
    const mergedValue = only?.present ? deepCloneJson(only.value) : null;
    return {
      status: 'ok',
      mergedValue,
      mergedText: `${JSON.stringify(mergedValue, null, indent)}\n`,
      appliedKeys,
      preservedKeys,
    };
  }

  const mergedObj: Record<string, unknown> = {};
  for (const leaf of resolvedLeaves) {
    if (!leaf.present) continue;
    if (leaf.entry.segments.length === 0) continue;
    setNestedJsonValue(mergedObj, leaf.entry.segments, leaf.value);
  }

  return {
    status: 'ok',
    mergedValue: mergedObj,
    mergedText: `${JSON.stringify(mergedObj, null, indent)}\n`,
    appliedKeys,
    preservedKeys,
  };
}

// ---------------------------------------------------------------------------
// 3. Markdown Section (`# / ## / ###`) Multi-Node Merge
// ---------------------------------------------------------------------------

export const MARKDOWN_PREAMBLE_KEY = '__preamble__' as const;

export interface MarkdownSectionBlock {
  /** Stable unique section key (e.g. `'__preamble__'`, `'## 第一站'`, or disambiguated duplicate). */
  sectionKey: string;
  /** Heading level (0 for preamble, 1..3 for `#`/`##`/`###`). */
  level: 0 | 1 | 2 | 3;
  /** Plain heading title without leading `#` markers (empty string for preamble). */
  headingTitle: string;
  /** Exact heading line without trailing newline (empty for preamble). */
  headingLine: string;
  /** Exact original block bytes (concatenating all rawBlocks reproduces original document losslessly). */
  rawBlock: string;
  /** Semantic comparison form (trailing blank lines trimmed so adjacent insertions never cause false conflicts). */
  normalizedContent: string;
}

export interface MarkdownResolutionChoice {
  nodeId?: string;
  customText?: string;
  deleteSection?: boolean;
}

export interface PlanMarkdownSectionMultiMergeInput {
  baseText?: string | null;
  nodeTexts: StructuredNodeTextsArg;
  /**
   * Optional heading preference map (accepts exact `sectionKey` like `"## 步行路线"`,
   * plain heading title `"步行路线"`, or heading keyword), mapping to `nodeId` or `alias`.
   */
  preferredNodeByHeading?: Record<string, string>;
  explicitChoices?: Record<string, MarkdownResolutionChoice>;
}

export interface MarkdownSectionMergeEntry {
  sectionKey: string;
  level: 0 | 1 | 2 | 3;
  headingTitle: string;
  basePresent: boolean;
  baseRawBlock: string;
  baseNormalized: string;
  nodePresent: Record<string, boolean>;
  nodeRawBlocks: Record<string, string>;
  nodeNormalized: Record<string, string>;
  changedByNodeIds: string[];
  outcome: 'clean_apply' | 'hold_conflict' | 'skip_unchanged';
  chosenNodeId?: string;
  chosenPresent?: boolean;
  chosenRawBlock?: string;
  chosenNormalized?: string;
  reason: string;
}

export interface MarkdownSectionMultiMergePlan {
  status: 'ok';
  items: StructuredSectionMergeItem[];
  sections: MarkdownSectionMergeEntry[];
  changedHeadings: string[];
  conflictHeadings: string[];
  conflictCount: number;
  unchangedCount: number;
  hasChanges: boolean;
  lineEnding: '\n' | '\r\n';
  baseEndedWithNewline: boolean;
  nodeOrder: Array<{ nodeId: string; alias: string }>;
}

export interface ApplyMarkdownSectionMultiMergeOptions {
  resolutions?: Record<string, MarkdownResolutionChoice>;
  /** Optional checkbox subset of sectionKeys to apply; omitted applies all changed sections. */
  selectedSectionKeys?: string[];
}

export type ApplyMarkdownSectionMultiMergeResult =
  | {
      status: 'ok';
      mergedText: string;
      appliedHeadings: string[];
      preservedHeadings: string[];
    }
  | {
      status: 'conflict_hold';
      unresolvedHeadings: string[];
      details: string[];
    };

function normalizeSectionContent(rawBlock: string): string {
  return rawBlock.replace(/\r\n/g, '\n').replace(/[ \t]*\n+$/, '');
}

/**
 * Splits a Markdown document into lossless section blocks on ATX headings (`#`, `##`, `###`).
 * Respects fenced code blocks (` ``` ` and `~~~`) so `# comments` inside code blocks are never
 * mistaken for headings. Concatenating `block.rawBlock` reproduces the exact input string.
 */
export function parseMarkdownSections(text: string): MarkdownSectionBlock[] {
  if (text.length === 0) return [];

  const normalized = text.replace(/\r\n/g, '\n');
  // Split while preserving exact line terminators
  const linesWithBreaks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    const nl = normalized.indexOf('\n', start);
    if (nl < 0) {
      linesWithBreaks.push(normalized.slice(start));
      break;
    }
    linesWithBreaks.push(normalized.slice(start, nl + 1));
    start = nl + 1;
  }

  interface RawSplit {
    level: 0 | 1 | 2 | 3;
    headingTitle: string;
    headingLine: string;
    lines: string[];
  }

  const splits: RawSplit[] = [];
  let current: RawSplit | null = null;
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (const lineWithBreak of linesWithBreaks) {
    const lineNoBreak = lineWithBreak.endsWith('\n')
      ? lineWithBreak.slice(0, -1)
      : lineWithBreak;

    // Track fenced code blocks (CommonMark: 0-3 leading spaces + 3+ backticks or tildes)
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lineNoBreak);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '';
      const rest = fenceMatch[2] ?? '';
      const ch = marker[0] as '`' | '~';
      if (activeFenceChar === null) {
        // Opening backtick fence cannot contain backticks in info string
        if (!(ch === '`' && rest.includes('`'))) {
          activeFenceChar = ch;
          activeFenceLen = marker.length;
        }
      } else if (ch === activeFenceChar && marker.length >= activeFenceLen && rest.trim() === '') {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }

    const headingMatch =
      activeFenceChar === null
        ? /^(#{1,3})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(lineNoBreak)
        : null;

    if (headingMatch) {
      const hashes = headingMatch[1] ?? '#';
      const title = (headingMatch[2] ?? '').trim();
      const level = hashes.length as 1 | 2 | 3;
      const headingLine = `${hashes} ${title}`;
      current = {
        level,
        headingTitle: title,
        headingLine,
        lines: [lineWithBreak],
      };
      splits.push(current);
    } else {
      if (!current) {
        current = {
          level: 0,
          headingTitle: '',
          headingLine: '',
          lines: [],
        };
        splits.push(current);
      }
      current.lines.push(lineWithBreak);
    }
  }

  // Assign deterministic unique sectionKeys (disambiguating duplicate headings cleanly)
  const keyCounts = new Map<string, number>();
  const blocks: MarkdownSectionBlock[] = [];
  for (const sp of splits) {
    const baseKey = sp.level === 0 ? MARKDOWN_PREAMBLE_KEY : sp.headingLine;
    const count = (keyCounts.get(baseKey) ?? 0) + 1;
    keyCounts.set(baseKey, count);
    const sectionKey = count === 1 ? baseKey : `${baseKey} (#${count})`;
    const rawBlock = sp.lines.join('');
    blocks.push({
      sectionKey,
      level: sp.level,
      headingTitle: sp.headingTitle,
      headingLine: sp.headingLine,
      rawBlock,
      normalizedContent: normalizeSectionContent(rawBlock),
    });
  }

  return blocks;
}

function stripHeadingMarkers(text: string): string {
  return text.replace(/^#{1,6}\s+/, '').trim().toLowerCase();
}

function resolveMarkdownPreference(
  sectionKey: string,
  headingTitle: string,
  preferredNodeByHeading: Record<string, string> | undefined,
  nodes: ReadonlyArray<{ nodeId: string; alias: string }>,
): { nodeId: string; alias: string; matchedKey: string } | undefined {
  if (!preferredNodeByHeading) return undefined;

  // 1. Exact sectionKey match (e.g. "## 第一站" or "__preamble__")
  if (Object.prototype.hasOwnProperty.call(preferredNodeByHeading, sectionKey)) {
    const resolved = resolvePreferredNodeId(preferredNodeByHeading[sectionKey], nodes);
    if (resolved) return { ...resolved, matchedKey: sectionKey };
  }

  if (sectionKey === MARKDOWN_PREAMBLE_KEY) return undefined;

  const titleLower = headingTitle.trim().toLowerCase();
  const keyStripped = stripHeadingMarkers(sectionKey);

  // 2. Exact heading title match (case-insensitive, ignoring leading `#`)
  for (const [prefKey, prefTarget] of Object.entries(preferredNodeByHeading)) {
    const prefNorm = stripHeadingMarkers(prefKey);
    if (prefNorm && (prefNorm === titleLower || prefNorm === keyStripped)) {
      const resolved = resolvePreferredNodeId(prefTarget, nodes);
      if (resolved) return { ...resolved, matchedKey: prefKey };
    }
  }

  // 3. Longest unambiguous substring match against heading title (for natural-language clauses)
  const partialMatches: Array<{
    prefKey: string;
    prefLen: number;
    node: { nodeId: string; alias: string };
  }> = [];
  for (const [prefKey, prefTarget] of Object.entries(preferredNodeByHeading)) {
    const prefNorm = stripHeadingMarkers(prefKey);
    if (prefNorm.length < 2) continue;
    if (titleLower.includes(prefNorm)) {
      const resolved = resolvePreferredNodeId(prefTarget, nodes);
      if (resolved) {
        partialMatches.push({ prefKey, prefLen: prefNorm.length, node: resolved });
      }
    }
  }

  if (partialMatches.length === 0) return undefined;
  partialMatches.sort((a, b) => b.prefLen - a.prefLen);
  const best = partialMatches[0]!;
  // If another match has the exact same specificity length but points to a DIFFERENT node, refuse to guess
  const ambiguousTie = partialMatches.some(
    (m) => m.prefLen === best.prefLen && m.node.nodeId !== best.node.nodeId,
  );
  if (ambiguousTie) return undefined;
  return { ...best.node, matchedKey: best.prefKey };
}

export function planMarkdownSectionMultiMerge(
  input: PlanMarkdownSectionMultiMergeInput,
): MarkdownSectionMultiMergePlan {
  const rawBase = input.baseText ?? '';
  const lineEnding: '\n' | '\r\n' = rawBase.includes('\r\n') ? '\r\n' : '\n';
  const baseEndedWithNewline = rawBase.length === 0 ? true : rawBase.endsWith('\n');
  const normalizedNodes = normalizeNodeTexts(input.nodeTexts);
  const nodeOrder = normalizedNodes.map((n) => ({ nodeId: n.nodeId, alias: n.alias }));

  const baseBlocks = parseMarkdownSections(rawBase);
  const baseByKey = new Map<string, MarkdownSectionBlock>();
  for (const b of baseBlocks) baseByKey.set(b.sectionKey, b);

  const nodeBlocksById = new Map<string, MarkdownSectionBlock[]>();
  const nodeMapById = new Map<string, Map<string, MarkdownSectionBlock>>();
  for (const n of normalizedNodes) {
    const blocks = parseMarkdownSections(n.value);
    nodeBlocksById.set(n.nodeId, blocks);
    const map = new Map<string, MarkdownSectionBlock>();
    for (const b of blocks) map.set(b.sectionKey, b);
    nodeMapById.set(n.nodeId, map);
  }

  // Construct deterministic merged section order:
  // Start from Base section order, inserting newly added node sections immediately after their
  // nearest preceding section that already exists in our ordered list.
  const orderedKeys: string[] = baseBlocks.map((b) => b.sectionKey);
  const knownOrderSet = new Set<string>(orderedKeys);
  const metaByKey = new Map<string, { level: 0 | 1 | 2 | 3; headingTitle: string }>();
  for (const b of baseBlocks) {
    metaByKey.set(b.sectionKey, { level: b.level, headingTitle: b.headingTitle });
  }

  for (const n of normalizedNodes) {
    const blocks = nodeBlocksById.get(n.nodeId) ?? [];
    for (let idx = 0; idx < blocks.length; idx++) {
      const blk = blocks[idx];
      if (!blk || knownOrderSet.has(blk.sectionKey)) continue;
      metaByKey.set(blk.sectionKey, { level: blk.level, headingTitle: blk.headingTitle });

      if (blk.sectionKey === MARKDOWN_PREAMBLE_KEY) {
        orderedKeys.unshift(blk.sectionKey);
        knownOrderSet.add(blk.sectionKey);
        continue;
      }

      // Find nearest preceding section from this node that is already placed
      let insertPos = orderedKeys.length;
      for (let prev = idx - 1; prev >= 0; prev--) {
        const prevKey = blocks[prev]?.sectionKey;
        if (prevKey && knownOrderSet.has(prevKey)) {
          const foundIdx = orderedKeys.indexOf(prevKey);
          if (foundIdx >= 0) {
            insertPos = foundIdx + 1;
            break;
          }
        }
      }
      orderedKeys.splice(insertPos, 0, blk.sectionKey);
      knownOrderSet.add(blk.sectionKey);
    }
  }

  const sections: MarkdownSectionMergeEntry[] = [];
  const items: StructuredSectionMergeItem[] = [];
  const changedHeadings: string[] = [];
  const conflictHeadings: string[] = [];
  let unchangedCount = 0;

  for (const sectionKey of orderedKeys) {
    const meta = metaByKey.get(sectionKey) ?? { level: 0 as const, headingTitle: '' };
    const baseBlock = baseByKey.get(sectionKey);
    const basePresent = Boolean(baseBlock);
    const baseRawBlock = baseBlock?.rawBlock ?? '';
    const baseNormalized = baseBlock?.normalizedContent ?? '';
    const baseToken = basePresent ? `P:${baseNormalized}` : 'MISSING';

    const nodePresent: Record<string, boolean> = {};
    const nodeRawBlocks: Record<string, string> = {};
    const nodeNormalized: Record<string, string> = {};
    const changedNodes: Array<{
      nodeId: string;
      alias: string;
      token: string;
      present: boolean;
      rawBlock: string;
      normalized: string;
    }> = [];

    for (const n of nodeOrder) {
      const blk = nodeMapById.get(n.nodeId)?.get(sectionKey);
      const present = Boolean(blk);
      const rawBlk = blk?.rawBlock ?? '';
      const norm = blk?.normalizedContent ?? '';
      const token = present ? `P:${norm}` : 'MISSING';
      nodePresent[n.nodeId] = present;
      nodeRawBlocks[n.nodeId] = rawBlk;
      nodeNormalized[n.nodeId] = norm;
      if (token !== baseToken) {
        changedNodes.push({
          nodeId: n.nodeId,
          alias: n.alias,
          token,
          present,
          rawBlock: rawBlk,
          normalized: norm,
        });
      }
    }

    let outcome: 'clean_apply' | 'hold_conflict' | 'skip_unchanged';
    let chosenNodeId: string | undefined;
    let chosenPresent: boolean | undefined;
    let chosenRawBlock: string | undefined;
    let chosenNormalized: string | undefined;
    let reason: string;

    if (changedNodes.length === 0) {
      outcome = 'skip_unchanged';
      chosenPresent = basePresent;
      chosenRawBlock = baseRawBlock;
      chosenNormalized = baseNormalized;
      reason = 'Section unchanged relative to Base';
      unchangedCount += 1;
    } else {
      changedHeadings.push(sectionKey);
      const explicit = input.explicitChoices?.[sectionKey];
      const preference = resolveMarkdownPreference(
        sectionKey,
        meta.headingTitle,
        input.preferredNodeByHeading,
        nodeOrder,
      );

      if (explicit?.deleteSection) {
        outcome = 'clean_apply';
        chosenPresent = false;
        chosenRawBlock = '';
        chosenNormalized = '';
        reason = 'Explicitly removed section';
      } else if (explicit && explicit.customText !== undefined) {
        outcome = 'clean_apply';
        chosenPresent = true;
        chosenRawBlock = explicit.customText.replace(/\r\n/g, '\n');
        chosenNormalized = normalizeSectionContent(chosenRawBlock);
        reason = 'Applied explicit custom Markdown section text';
      } else if (explicit?.nodeId) {
        const chosen = resolvePreferredNodeId(explicit.nodeId, nodeOrder);
        if (chosen) {
          outcome = 'clean_apply';
          chosenNodeId = chosen.nodeId;
          chosenPresent = Boolean(nodePresent[chosen.nodeId]);
          chosenRawBlock = nodeRawBlocks[chosen.nodeId] ?? '';
          chosenNormalized = nodeNormalized[chosen.nodeId] ?? '';
          reason = `Selected explicit choice from node ${chosen.alias}`;
        } else {
          outcome = 'hold_conflict';
          reason = `Explicit choice node "${explicit.nodeId}" not found`;
        }
      } else if (preference) {
        outcome = 'clean_apply';
        chosenNodeId = preference.nodeId;
        chosenPresent = Boolean(nodePresent[preference.nodeId]);
        chosenRawBlock = nodeRawBlocks[preference.nodeId] ?? '';
        chosenNormalized = nodeNormalized[preference.nodeId] ?? '';
        reason = `Preferred node ${preference.alias} for section "${preference.matchedKey}"`;
      } else {
        const uniqueTokens = new Set(changedNodes.map((c) => c.token));
        if (uniqueTokens.size === 1) {
          const winner = changedNodes[0]!;
          outcome = 'clean_apply';
          chosenNodeId = winner.nodeId;
          chosenPresent = winner.present;
          chosenRawBlock = winner.rawBlock;
          chosenNormalized = winner.normalized;
          reason =
            changedNodes.length === 1
              ? `Only node ${winner.alias} modified section "${sectionKey}"`
              : `Nodes ${changedNodes.map((c) => c.alias).join(', ')} converged on the same section content`;
        } else {
          outcome = 'hold_conflict';
          reason = `Conflicting Markdown edits in section "${sectionKey}" across nodes ${changedNodes
            .map((c) => c.alias)
            .join(' vs ')}`;
        }
      }

      if (outcome === 'hold_conflict') {
        conflictHeadings.push(sectionKey);
      }
    }

    sections.push({
      sectionKey,
      level: meta.level,
      headingTitle: meta.headingTitle,
      basePresent,
      baseRawBlock,
      baseNormalized,
      nodePresent,
      nodeRawBlocks,
      nodeNormalized,
      changedByNodeIds: changedNodes.map((c) => c.nodeId),
      outcome,
      ...(chosenNodeId ? { chosenNodeId } : {}),
      ...(chosenPresent !== undefined ? { chosenPresent } : {}),
      ...(chosenRawBlock !== undefined ? { chosenRawBlock } : {}),
      ...(chosenNormalized !== undefined ? { chosenNormalized } : {}),
      reason,
    });

    items.push({
      sectionKey,
      kind: 'markdown_heading',
      baseValue: baseNormalized,
      nodeValues: nodeNormalized,
      ...(chosenNodeId ? { chosenNodeId } : {}),
      ...(chosenNormalized !== undefined ? { chosenValue: chosenNormalized } : {}),
      outcome,
      reason,
    });
  }

  return {
    status: 'ok',
    items,
    sections,
    changedHeadings,
    conflictHeadings,
    conflictCount: conflictHeadings.length,
    unchangedCount,
    hasChanges: changedHeadings.length > 0,
    lineEnding,
    baseEndedWithNewline,
    nodeOrder,
  };
}

export function applyMarkdownSectionMultiMerge(
  plan: MarkdownSectionMultiMergePlan,
  opts?: ApplyMarkdownSectionMultiMergeOptions,
): ApplyMarkdownSectionMultiMergeResult {
  const selectedSet = opts?.selectedSectionKeys ? new Set(opts.selectedSectionKeys) : undefined;
  const unresolvedHeadings: string[] = [];
  const unresolvedDetails: string[] = [];

  const chosenBlocks: Array<{
    sectionKey: string;
    present: boolean;
    rawBlock: string;
    normalized: string;
    applied: boolean;
    fromBaseVerbatim: boolean;
  }> = [];

  for (const sec of plan.sections) {
    if (sec.outcome === 'skip_unchanged') {
      chosenBlocks.push({
        sectionKey: sec.sectionKey,
        present: sec.basePresent,
        rawBlock: sec.baseRawBlock,
        normalized: sec.baseNormalized,
        applied: false,
        fromBaseVerbatim: true,
      });
      continue;
    }

    if (selectedSet && !selectedSet.has(sec.sectionKey)) {
      chosenBlocks.push({
        sectionKey: sec.sectionKey,
        present: sec.basePresent,
        rawBlock: sec.baseRawBlock,
        normalized: sec.baseNormalized,
        applied: false,
        fromBaseVerbatim: true,
      });
      continue;
    }

    const res = opts?.resolutions?.[sec.sectionKey];
    if (res?.deleteSection) {
      chosenBlocks.push({
        sectionKey: sec.sectionKey,
        present: false,
        rawBlock: '',
        normalized: '',
        applied: true,
        fromBaseVerbatim: false,
      });
    } else if (res && res.customText !== undefined) {
      const raw = res.customText.replace(/\r\n/g, '\n');
      chosenBlocks.push({
        sectionKey: sec.sectionKey,
        present: true,
        rawBlock: raw,
        normalized: normalizeSectionContent(raw),
        applied: true,
        fromBaseVerbatim: false,
      });
    } else if (res?.nodeId) {
      const chosen = resolvePreferredNodeId(res.nodeId, plan.nodeOrder);
      if (!chosen) {
        unresolvedHeadings.push(sec.sectionKey);
        unresolvedDetails.push(
          `Resolution node "${res.nodeId}" for section "${sec.sectionKey}" not found`,
        );
        continue;
      }
      const present = Boolean(sec.nodePresent[chosen.nodeId]);
      const raw = sec.nodeRawBlocks[chosen.nodeId] ?? '';
      chosenBlocks.push({
        sectionKey: sec.sectionKey,
        present,
        rawBlock: raw,
        normalized: sec.nodeNormalized[chosen.nodeId] ?? '',
        applied: true,
        fromBaseVerbatim: false,
      });
    } else if (sec.outcome === 'clean_apply') {
      const present = Boolean(sec.chosenPresent);
      const raw = sec.chosenRawBlock ?? '';
      chosenBlocks.push({
        sectionKey: sec.sectionKey,
        present,
        rawBlock: raw,
        normalized: sec.chosenNormalized ?? '',
        applied: true,
        fromBaseVerbatim: false,
      });
    } else {
      unresolvedHeadings.push(sec.sectionKey);
      unresolvedDetails.push(sec.reason);
    }
  }

  if (unresolvedHeadings.length > 0) {
    return {
      status: 'conflict_hold',
      unresolvedHeadings,
      details: unresolvedDetails,
    };
  }

  const appliedHeadings = chosenBlocks.filter((b) => b.applied).map((b) => b.sectionKey);
  const preservedHeadings = chosenBlocks.filter((b) => !b.applied).map((b) => b.sectionKey);

  // Assemble merged document losslessly:
  // - If nothing changed at all, emit exact concatenated Base rawBlocks!
  // - Otherwise, keep unmodified sections' internal lines verbatim and guarantee clean blank-line
  //   separation whenever a section is followed by another section so headings never collide.
  const emitted = chosenBlocks.filter((b) => b.present);
  if (emitted.length === 0) {
    return {
      status: 'ok',
      mergedText: '',
      appliedHeadings,
      preservedHeadings,
    };
  }

  let mergedLf: string;
  if (appliedHeadings.length === 0 && emitted.every((b) => b.fromBaseVerbatim)) {
    mergedLf = emitted.map((b) => b.rawBlock).join('');
  } else {
    const parts: string[] = [];
    for (let i = 0; i < emitted.length; i++) {
      const curr = emitted[i]!;
      const isLast = i === emitted.length - 1;

      if (!isLast) {
        // Ensure unmodified block retains its exact original trailing newlines if >= 1 newline,
        // or add '\n\n' if a trailing section suddenly has a new section inserted after it.
        if (curr.fromBaseVerbatim && curr.rawBlock.endsWith('\n')) {
          // If the next section is newly inserted and curr only ended with a single '\n', add one blank line
          const next = emitted[i + 1];
          if (next && !next.fromBaseVerbatim && !curr.rawBlock.endsWith('\n\n')) {
            parts.push(`${curr.normalized}\n\n`);
          } else {
            parts.push(curr.rawBlock);
          }
        } else {
          parts.push(`${curr.normalized}\n\n`);
        }
      } else {
        // Last section: preserve exact trailing newline style
        if (curr.fromBaseVerbatim) {
          const trimmed = curr.rawBlock.endsWith('\n\n')
            ? `${curr.normalized}${plan.baseEndedWithNewline ? '\n' : ''}`
            : curr.rawBlock;
          parts.push(trimmed);
        } else {
          parts.push(`${curr.normalized}${plan.baseEndedWithNewline ? '\n' : ''}`);
        }
      }
    }
    mergedLf = parts.join('');
  }

  const mergedText = plan.lineEnding === '\r\n' ? mergedLf.replace(/\n/g, '\r\n') : mergedLf;

  return {
    status: 'ok',
    mergedText,
    appliedHeadings,
    preservedHeadings,
  };
}
