/**
 * Stage 8A · Codex §4 Visual Decision Impact Propagation Analyzer (`DecisionImpactAnalyzer`).
 *
 * Security, honesty & determinism invariants:
 * - 100% deterministic zero-API-key baseline: works completely offline with zero external npm dependencies.
 * - Audits the FULL simulated post-publish merged workspace (`buildSimulatedMergedWorkspace`), NEVER just `output/`
 *   in isolation (Codex Q3), and NEVER mutates disk.
 * - Skips `.git`, symlinks (`lstatSync`), binary files, invalid UTF-8, and oversized files (`> 256 KiB` default),
 *   honestly recording every skipped entry in `excludedFiles` and `coverageNote`.
 * - Strictly distinguishes `evidenceBasis: 'deterministic_rule' | 'exact_quote' | 'model_suggestion'`.
 *   Optional LLM `modelAuditHints` are ALWAYS forced to `'model_suggestion'` and NEVER override deterministic rules.
 * - Strictly filters `activeDecisions` to active confirmed `human_verified` decisions only (excluding retracted,
 *   conflicted, expired, superseded, `system_observed`, and `agent_reported` records per Codex P0-2).
 * - Strictly ZERO `hostPath`, personal home paths, or secret leakage across every output field.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DecisionImpactEvidenceBasis,
  DecisionImpactItem,
  DecisionImpactMap,
  DecisionImpactStatus,
  HumanConstraintRevision,
  HumanDecisionRecord,
  HumanDecisionStatus,
} from '@batonpass/protocol';
import { sanitizeTrajectoryText } from './trajectory-store.js';

export const DEFAULT_MAX_WORKSPACE_FILE_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_MAX_WORKSPACE_TOTAL_BYTES = 4 * 1024 * 1024; // 4 MiB

const ACTIVE_CONFIRMED_DECISION_STATUSES = new Set<HumanDecisionStatus>([
  'confirmed',
  'received',
  'applied',
  'verified',
]);

const VALID_IMPACT_STATUSES = new Set<DecisionImpactStatus>([
  'aligned',
  'needs_review',
  'contradiction',
  'preserved_unaffected',
  'unknown',
]);

const VALID_SOURCE_KINDS = new Set<DecisionImpactItem['sourceKind']>([
  'human_decision',
  'human_revision',
  'constraint_rule',
  'cross_file_audit',
]);

const BINARY_EXTENSIONS = new Set<string>([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.tiff',
  '.tif',
  '.heic',
  '.icns',
  '.pdf',
  '.xlsx',
  '.xls',
  '.xlsm',
  '.docx',
  '.doc',
  '.pptx',
  '.ppt',
  '.zip',
  '.gz',
  '.tgz',
  '.tar',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.mp3',
  '.mp4',
  '.mov',
  '.m4a',
  '.wav',
  '.avi',
  '.mkv',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.dmg',
  '.pkg',
  '.dylib',
  '.so',
  '.dll',
  '.exe',
  '.bin',
  '.o',
  '.a',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.wasm',
]);

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

// ---------------------------------------------------------------------------
// Public Types & Errors
// ---------------------------------------------------------------------------

export type DecisionImpactErrorCode =
  | 'UNSAFE_PATH'
  | 'INVALID_RELATIVE_PATH'
  | 'INVALID_REVISION'
  | 'INVALID_ARGUMENT';

export class DecisionImpactError extends Error {
  readonly code: DecisionImpactErrorCode;

  constructor(code: DecisionImpactErrorCode, message: string) {
    super(message);
    this.name = 'DecisionImpactError';
    this.code = code;
  }
}

export type SimulatedWorkspaceExcludeReason =
  | 'git_internal'
  | 'symlink'
  | 'binary_file'
  | 'invalid_utf8'
  | 'oversized'
  | 'total_budget_exceeded'
  | 'unreadable';

export interface SimulatedWorkspaceExcludedFile {
  relativePath: string;
  reason: SimulatedWorkspaceExcludeReason;
  byteLength?: number;
  detail?: string;
}

export interface BuildSimulatedMergedWorkspaceOptions {
  /** Live target workspace directory (strictly read-only; NEVER mutated). */
  liveTargetDir: string;
  /** Selected staged files overlaid on top of `liveTargetDir`. */
  stagedFilesByRelPath:
    | ReadonlyMap<string, string | Buffer>
    | Readonly<Record<string, string | Buffer>>;
  /** Optional relative paths explicitly deleted in the staged merge selection. */
  deletedRelPaths?: Iterable<string>;
  /** Per-file byte limit (default 256 KiB). */
  maxFileBytes?: number;
  /** Aggregate text byte cap across the simulated workspace (default 4 MiB). */
  maxTotalBytes?: number;
}

export interface SimulatedMergedWorkspace {
  /** Complete simulated post-publish text workspace (sorted relative POSIX paths -> UTF-8 string). */
  files: Record<string, string>;
  /** Relative paths supplied/overwritten by `stagedFilesByRelPath` included as text. */
  stagedRelPaths: string[];
  /** Relative paths preserved untouched from `liveTargetDir`. */
  preservedLiveRelPaths: string[];
  /** Relative paths removed by `deletedRelPaths`. */
  deletedRelPaths: string[];
  /** Honest disclosure of skipped/unaudited files (zero hostPath). */
  excludedFiles: SimulatedWorkspaceExcludedFile[];
  totalTextBytes: number;
}

export interface ModelAuditHintInput {
  sourceKind?: DecisionImpactItem['sourceKind'];
  sourceId?: string;
  sourceSummary: string;
  relativePath: string;
  locationHint?: string;
  lineNumber?: number;
  excerpt?: string;
  status: DecisionImpactStatus;
  /** Ignored on ingest: engine ALWAYS enforces `'model_suggestion'` for model hints. */
  evidenceBasis?: DecisionImpactEvidenceBasis;
  explanation: string;
}

export interface AnalyzeDecisionImpactOptions {
  mergeId: string;
  planRevision: number;
  /** Output of `buildSimulatedMergedWorkspace(...)` or a plain `Record<string, string>` file map. */
  workspace: SimulatedMergedWorkspace | Readonly<Record<string, string>>;
  /** Optional human merge intent (e.g. "保留 A 的现场编程和 B 的圆桌互动，预算不涨"). */
  mergeInstruction?: string;
  /** Candidate decisions; strictly filtered to active confirmed `human_verified` decisions only. */
  activeDecisions?: readonly HumanDecisionRecord[];
  /** Mid-flight human constraint updates / inline edits (chronologically later overrides earlier). */
  revisions?: readonly HumanConstraintRevision[];
  /** Optional excluded files (automatically read when `workspace` is `SimulatedMergedWorkspace`). */
  excludedFiles?: readonly SimulatedWorkspaceExcludedFile[];
  /** Optional LLM semantic audit findings (strictly forced to `evidenceBasis: 'model_suggestion'`). */
  modelAuditHints?: readonly ModelAuditHintInput[];
  /** Explicitly signals whether semantic LLM audit actually ran (defaults to `modelAuditHints.length > 0`). */
  semanticAuditExecuted?: boolean;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface ApplyInlineHumanRevisionInput {
  revisionId?: string;
  mergeId: string;
  constraintText: string;
  targetImpactId?: string;
  targetRelativePath?: string;
  targetReplacementText?: string;
  createdAt?: number;
}

export interface RevisionDeltaBrief {
  mergeId: string;
  planRevision: number;
  generatedAt: number;
  updatedConstraints: Array<{
    revisionId: string;
    constraintText: string;
    targetImpactId?: string;
    targetRelativePath?: string;
    targetReplacementText?: string;
  }>;
  humanResolvedItems: DecisionImpactItem[];
  remainingImpactedItems: DecisionImpactItem[];
  unknownItems: DecisionImpactItem[];
  preservedItems: DecisionImpactItem[];
  markdown: string;
}

export interface DecisionImpactAnalyzerOptions {
  now?: () => number;
  defaultMaxFileBytes?: number;
  defaultMaxTotalBytes?: number;
}

// ---------------------------------------------------------------------------
// Path Normalization & Sanitization Helpers
// ---------------------------------------------------------------------------

function normalizeSafeRelativePath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new DecisionImpactError('INVALID_RELATIVE_PATH', 'Relative path must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new DecisionImpactError('INVALID_RELATIVE_PATH', 'Relative path must be non-empty without NUL bytes.');
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new DecisionImpactError('INVALID_RELATIVE_PATH', 'Absolute paths are not allowed as workspace relative paths.');
  }
  const posix = trimmed.replace(/\\/g, '/');
  const rawSegments = posix.split('/');
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new DecisionImpactError('INVALID_RELATIVE_PATH', 'Path traversal ("..") is forbidden in relativePath.');
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new DecisionImpactError('INVALID_RELATIVE_PATH', 'Relative path resolved to empty path.');
  }
  if (cleanSegments[0] === '.git') {
    throw new DecisionImpactError('INVALID_RELATIVE_PATH', 'Internal .git paths are not allowed.');
  }
  return cleanSegments.join('/');
}

function tryNormalizeHintRelativePath(raw: string): string {
  if (raw === '(workspace)') return '(workspace)';
  try {
    return normalizeSafeRelativePath(raw);
  } catch {
    return '(workspace)';
  }
}

function isBinaryExtension(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase();
  return ext.length > 0 && BINARY_EXTENSIONS.has(ext);
}

function decodeUtf8TextBuffer(
  buf: Buffer,
  relPath: string,
  maxFileBytes: number,
): { ok: true; text: string; byteLength: number } | { ok: false; reason: SimulatedWorkspaceExcludeReason; byteLength: number } {
  const byteLength = buf.byteLength;
  if (byteLength > maxFileBytes) {
    return { ok: false, reason: 'oversized', byteLength };
  }
  if (isBinaryExtension(relPath)) {
    return { ok: false, reason: 'binary_file', byteLength };
  }
  if (buf.includes(0)) {
    return { ok: false, reason: 'binary_file', byteLength };
  }
  try {
    const text = UTF8_FATAL_DECODER.decode(buf);
    return { ok: true, text, byteLength };
  } catch {
    return { ok: false, reason: 'invalid_utf8', byteLength };
  }
}

function isSimulatedMergedWorkspace(
  input: SimulatedMergedWorkspace | Readonly<Record<string, string>>,
): input is SimulatedMergedWorkspace {
  return (
    typeof input === 'object' &&
    input !== null &&
    'files' in input &&
    typeof (input as SimulatedMergedWorkspace).files === 'object' &&
    (input as SimulatedMergedWorkspace).files !== null &&
    Array.isArray((input as SimulatedMergedWorkspace).excludedFiles)
  );
}

function sanitizeShort(raw: string, maxLen = 180): string {
  return sanitizeTrajectoryText(raw, maxLen);
}

function sanitizeExcerpt(raw: string): string {
  return sanitizeTrajectoryText(raw, 180);
}

// ---------------------------------------------------------------------------
// 1. Read-Only Simulated Post-Publish Workspace Builder (Codex Q3)
// ---------------------------------------------------------------------------

export function buildSimulatedMergedWorkspace(
  opts: BuildSimulatedMergedWorkspaceOptions,
): SimulatedMergedWorkspace {
  const maxFileBytes =
    typeof opts.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : DEFAULT_MAX_WORKSPACE_FILE_BYTES;
  const maxTotalBytes =
    typeof opts.maxTotalBytes === 'number' && Number.isFinite(opts.maxTotalBytes) && opts.maxTotalBytes > 0
      ? Math.floor(opts.maxTotalBytes)
      : DEFAULT_MAX_WORKSPACE_TOTAL_BYTES;

  if (!opts.liveTargetDir || typeof opts.liveTargetDir !== 'string') {
    throw new DecisionImpactError('UNSAFE_PATH', 'liveTargetDir is required.');
  }

  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(opts.liveTargetDir);
  } catch {
    throw new DecisionImpactError('UNSAFE_PATH', 'liveTargetDir does not exist or is unreadable.');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new DecisionImpactError('UNSAFE_PATH', 'liveTargetDir must be a real directory (symlinks are rejected).');
  }

  // Normalize staged overlay map and deletion set first (fail fast on invalid paths).
  const stagedEntries = new Map<string, Buffer>();
  if (opts.stagedFilesByRelPath instanceof Map) {
    for (const [rawRel, content] of opts.stagedFilesByRelPath.entries()) {
      const rel = normalizeSafeRelativePath(rawRel);
      stagedEntries.set(rel, Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));
    }
  } else {
    for (const [rawRel, content] of Object.entries(opts.stagedFilesByRelPath)) {
      const rel = normalizeSafeRelativePath(rawRel);
      stagedEntries.set(rel, Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));
    }
  }

  const deletedSet = new Set<string>();
  if (opts.deletedRelPaths) {
    for (const rawRel of opts.deletedRelPaths) {
      const rel = normalizeSafeRelativePath(rawRel);
      deletedSet.add(rel);
      // Explicit delete removes any stale staged entry for the same path if both appeared.
      stagedEntries.delete(rel);
    }
  }

  const excludedFiles: SimulatedWorkspaceExcludedFile[] = [];
  const liveCandidates = new Map<string, string>(); // relPath -> fullPath

  const walk = (absDir: string, relPrefix: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(absDir).sort();
    } catch {
      excludedFiles.push({
        relativePath: relPrefix || '(root)',
        reason: 'unreadable',
      });
      return;
    }

    for (const name of names) {
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      if (name === '.git') {
        excludedFiles.push({
          relativePath: relPath,
          reason: 'git_internal',
        });
        continue;
      }
      const absPath = path.join(absDir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absPath);
      } catch {
        excludedFiles.push({
          relativePath: relPath,
          reason: 'unreadable',
        });
        continue;
      }

      if (st.isSymbolicLink()) {
        excludedFiles.push({
          relativePath: relPath,
          reason: 'symlink',
        });
        continue;
      }

      if (st.isDirectory()) {
        walk(absPath, relPath);
        continue;
      }

      if (!st.isFile()) {
        continue;
      }

      if (deletedSet.has(relPath)) {
        continue;
      }

      liveCandidates.set(relPath, absPath);
    }
  };

  walk(opts.liveTargetDir, '');

  // Merge union of live + staged relative paths in deterministic sorted order.
  const allRelPaths = Array.from(new Set([...liveCandidates.keys(), ...stagedEntries.keys()])).sort();

  const files: Record<string, string> = {};
  const stagedRelPaths: string[] = [];
  const preservedLiveRelPaths: string[] = [];
  let totalTextBytes = 0;

  for (const relPath of allRelPaths) {
    const stagedBuf = stagedEntries.get(relPath);
    if (stagedBuf !== undefined) {
      const decoded = decodeUtf8TextBuffer(stagedBuf, relPath, maxFileBytes);
      if (!decoded.ok) {
        excludedFiles.push({
          relativePath: relPath,
          reason: decoded.reason,
          byteLength: decoded.byteLength,
        });
        continue;
      }
      if (totalTextBytes + decoded.byteLength > maxTotalBytes) {
        excludedFiles.push({
          relativePath: relPath,
          reason: 'total_budget_exceeded',
          byteLength: decoded.byteLength,
        });
        continue;
      }
      files[relPath] = decoded.text;
      stagedRelPaths.push(relPath);
      totalTextBytes += decoded.byteLength;
      continue;
    }

    const absPath = liveCandidates.get(relPath);
    if (!absPath) continue;

    let st: fs.Stats;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      excludedFiles.push({ relativePath: relPath, reason: 'unreadable' });
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      excludedFiles.push({ relativePath: relPath, reason: 'symlink' });
      continue;
    }
    if (st.size > maxFileBytes) {
      excludedFiles.push({
        relativePath: relPath,
        reason: 'oversized',
        byteLength: st.size,
      });
      continue;
    }
    if (isBinaryExtension(relPath)) {
      excludedFiles.push({
        relativePath: relPath,
        reason: 'binary_file',
        byteLength: st.size,
      });
      continue;
    }

    let rawBuf: Buffer;
    try {
      rawBuf = fs.readFileSync(absPath);
    } catch {
      excludedFiles.push({ relativePath: relPath, reason: 'unreadable' });
      continue;
    }

    const decoded = decodeUtf8TextBuffer(rawBuf, relPath, maxFileBytes);
    if (!decoded.ok) {
      excludedFiles.push({
        relativePath: relPath,
        reason: decoded.reason,
        byteLength: decoded.byteLength,
      });
      continue;
    }
    if (totalTextBytes + decoded.byteLength > maxTotalBytes) {
      excludedFiles.push({
        relativePath: relPath,
        reason: 'total_budget_exceeded',
        byteLength: decoded.byteLength,
      });
      continue;
    }
    files[relPath] = decoded.text;
    preservedLiveRelPaths.push(relPath);
    totalTextBytes += decoded.byteLength;
  }

  excludedFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  return {
    files,
    stagedRelPaths,
    preservedLiveRelPaths,
    deletedRelPaths: Array.from(deletedSet).sort(),
    excludedFiles,
    totalTextBytes,
  };
}

// ---------------------------------------------------------------------------
// Internal Parsing & Domain Pattern Definitions
// ---------------------------------------------------------------------------

interface IndexedLine {
  lineNumber: number;
  text: string;
  heading?: string;
}

interface JsonLeaf {
  keyPath: string;
  leafKey: string;
  rawValue: unknown;
  stringValue: string;
  lineNumber?: number;
  excerpt: string;
}

interface ParsedWorkspaceFile {
  relativePath: string;
  content: string;
  lines: IndexedLine[];
  isJson: boolean;
  jsonValid: boolean;
  jsonError?: string;
  jsonErrorLine?: number;
  jsonLeaves: JsonLeaf[];
  role: 'agenda' | 'welcome' | 'budget' | 'equipment' | 'config' | 'other';
}

interface ActiveConstraintSource {
  id: string;
  kind: 'human_decision' | 'human_revision' | 'merge_instruction';
  summary: string;
  sourceKind: DecisionImpactItem['sourceKind'];
  priority: number; // Higher overrides lower: revision (300+) > decision (200+) > instruction (100)
  decision?: HumanDecisionRecord;
  revision?: HumanConstraintRevision;
}

// Seating / venue format patterns
const FIXED_SEATING_VENUE_RE =
  /固定排椅|剧院式|剧场式|阶梯教室|排椅场地|固定座位|礼堂式|排椅|\btheater\b|\btheatre\b|\bfixed[\s_-]*seating\b|\bfixed[\s_-]*rows?\b|\bfixed[\s_-]*chairs?\b|\bauditorium\b/i;

const FIXED_SEATING_ADAPTED_INTERACTION_RE =
  /前后排结对讨论|前后排讨论|结对讨论|相邻两人讨论|举手问答|排椅互动|\bpair[\s_-]*discussion\b|\bneighbor[\s_-]*discussion\b/i;

const ROUNDTABLE_RE =
  /圆桌互动|圆桌讨论|圆桌交流|圆桌|分桌讨论|分组围坐|围桌交流|围桌讨论|小组圆桌|自由拼桌|围坐交流|围坐讨论|\broundtable\b|\bround[\s_-]*tables?\b|\bgrouped[\s_-]*tables?\b|\bbreakout[\s_-]*tables?\b|\btable[\s_-]*groups?\b/i;

// Budget & refreshments patterns
const LOW_BUDGET_RE =
  /预算不涨|低预算|控预算|严控预算|不增加预算|预算受限|不超预算|预算维持不变|控制预算|\blow[\s_-]*budget\b|\bbudget[\s_-]*cap\b|\bno[\s_-]*budget[\s_-]*increase\b|\bcost[\s_-]*capped\b/i;

const PREMIUM_BUDGET_RE =
  /高端预算|高预算|不设预算上限|升级为高端茶歇|\bhigh[\s_-]*budget\b|\bpremium[\s_-]*budget\b|\bluxury[\s_-]*tier\b/i;

const LUXURY_REFRESHMENTS_RE =
  /手冲咖啡|精品咖啡|现磨手冲|精致茶点|高端茶歇|气泡饮|特调饮品|定制甜点|香槟|米其林|五星级外烩|豪华茶歇|精品外烩|\bpour[\s_-]*over(?:\s+coffee)?\b|\bartisan[\s_-]*(?:coffee|pastries)\b|\bspecialty[\s_-]*coffee\b|\bsparkling[\s_-]*drinks?\b|\bpremium[\s_-]*(?:catering|refreshments)\b|\bhigh[\s_-]*end[\s_-]*(?:catering|refreshments|tea[\s_-]*break)\b|\bchampagne\b/i;

const STANDARD_REFRESHMENTS_RE =
  /常规茶水|普通茶水|瓶装水|桶装水|基础茶歇|基础小点心|简餐|标准茶水|平价茶歇|常规点心|茶歇预算|茶歇条目|\bbasic[\s_-]*refreshments\b|\bbottled[\s_-]*water\b|\bstandard[\s_-]*tea\b|\bregular[\s_-]*coffee\b/i;

const BUDGET_OR_TEABREAK_LINE_RE =
  /茶歇|茶水|瓶装水|餐饮|点心|预算|费用|经费|\brefreshments?\b|\btea[\s_-]*break\b|\bcatering\b|\bbudget\b/i;

// Live Coding & equipment patterns
const LIVE_CODING_RE =
  /\blive[\s_-]*coding\b|现场编程|现场写代码|代码实操|实操演示|实时编码|现场代码演示|\bhands[\s_-]*on[\s_-]*coding\b/i;

const EQUIPMENT_CONTRADICTION_RE =
  /无投影|没有投影|无投屏|不提供投屏|无电源|没有电源|无插座|无网络|无[\s]*wi-?fi|没有[\s]*wi-?fi|仅口头分享|纯口头分享|不设演示设备|无演示设备|不支持代码演示|无代码演示|仅分享不做演示|\bno[\s_-]*projector\b|\bno[\s_-]*screen\b|\bno[\s_-]*hdmi\b|\bno[\s_-]*power\b|\bno[\s_-]*wi-?fi\b|\bno[\s_-]*internet\b|\bno[\s_-]*demo\b|\btalk[\s_-]*only\b|\baudio[\s_-]*only\b/i;

const EQUIP_DISPLAY_RE =
  /投影|投屏|\bhdmi\b|\busb-?c\b|转接头|大屏|演示屏|屏幕|\bprojector\b|\bdisplay[\s_-]*screen\b|\bscreen[\s_-]*mirror/i;
const EQUIP_POWER_RE = /电源|插座|插线板|拖线板|供电|\bpower[\s_-]*(?:strip|outlet|supply)\b|\bpower\b/i;
const EQUIP_NETWORK_RE = /\bwi-?fi\b|无线网络|稳定网络|备份热点|有线网络|局域网|\binternet\b|\bhotspot\b|\bnetwork\b/i;
const EQUIP_AUDIO_DEMO_RE = /演示设备|设备清单|麦克风|话筒|立麦|翻页笔|演示机|\bdemo[\s_-]*setup\b|\bav[\s_-]*checklist\b|\bmicrophone\b/i;

// Negation & replacement guards
const PRECEDING_NEGATION_RE =
  /(?:非|不是|(?:不再|无需|不用|取消|移除|去除|避免|禁止|不得|不|摒弃|淘汰|代替|替代)(?:使用|采用|提供|安排|设置|组织|保留|进行|设)?|without\s+|no\s+|not\s+|cancel(?:led|ed)?\s+|avoid\s+|remove\s+|drop\s+|replace\s+)[\s“"「(（]{0,4}$/i;

const FOLLOWING_REPLACED_RE =
  /^[\s”"」)）]{0,4}(?:已)?(?:被)?(?:改[成为]|换[成为]|调整[成为]|替换[成为]|升级[成为]|取消|移除|不可用|无法执行|\s+replaced\s+by|\s+changed\s+to|\s+cancelled)/i;

function findAffirmativeMatch(text: string, baseRe: RegExp): RegExpExecArray | null {
  const flags = baseRe.flags.includes('g') ? baseRe.flags : `${baseRe.flags}g`;
  const re = new RegExp(baseRe.source, flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const before = text.slice(Math.max(0, start - 18), start);
    const after = text.slice(end, Math.min(text.length, end + 18));
    if (PRECEDING_NEGATION_RE.test(before) || FOLLOWING_REPLACED_RE.test(after)) {
      continue;
    }
    return match;
  }
  return null;
}

function classifyFileRole(relativePath: string): ParsedWorkspaceFile['role'] {
  const lower = relativePath.toLowerCase();
  const base = path.posix.basename(lower);
  if (lower.endsWith('.json')) {
    if (/(?:budget|cost|catering|refresh)/.test(base)) return 'budget';
    if (/(?:equip|av|tech|hardware|checklist)/.test(base)) return 'equipment';
    return 'config';
  }
  if (/(?:welcome|invite|invitation|guest|letter|notice|email|mail)/.test(base)) return 'welcome';
  if (/(?:budget|cost|catering|refresh|tea|expense)/.test(base)) return 'budget';
  if (/(?:equip|av|tech|hardware|checklist|facility|logistics)/.test(base)) return 'equipment';
  if (/(?:agenda|plan|schedule|runsheet|program|outline|salon)/.test(base)) return 'agenda';
  return 'other';
}

function extractJsonErrorLine(content: string, errMsg: string): number | undefined {
  const lineMatch = /line\s+(\d+)/i.exec(errMsg);
  if (lineMatch && lineMatch[1]) {
    const n = Number(lineMatch[1]);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  const posMatch = /position\s+(\d+)/i.exec(errMsg);
  if (posMatch && posMatch[1]) {
    const pos = Number(posMatch[1]);
    if (Number.isInteger(pos) && pos >= 0) {
      const prefix = content.slice(0, Math.min(pos, content.length));
      return prefix.split(/\r?\n/).length;
    }
  }
  return undefined;
}

function findJsonKeyLine(lines: IndexedLine[], leafKey: string, valueHint: string): number | undefined {
  const escapedKey = leafKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyRe = new RegExp(`"${escapedKey}"\\s*:`);
  const candidates: number[] = [];
  for (const line of lines) {
    if (keyRe.test(line.text)) {
      candidates.push(line.lineNumber);
      if (valueHint && line.text.includes(valueHint)) {
        return line.lineNumber;
      }
    }
  }
  return candidates[0];
}

function flattenJsonLeaves(
  value: unknown,
  prefix: string,
  lines: IndexedLine[],
  out: JsonLeaf[],
): void {
  if (value === null || value === undefined) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      const nextPath = prefix ? `${prefix}[${idx}]` : `[${idx}]`;
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        const stringValue = String(item);
        const leafKey = prefix.split('.').pop() ?? prefix;
        const lineNumber = leafKey ? findJsonKeyLine(lines, leafKey, stringValue) : undefined;
        out.push({
          keyPath: nextPath,
          leafKey,
          rawValue: item,
          stringValue,
          lineNumber,
          excerpt: sanitizeExcerpt(`${nextPath}: ${JSON.stringify(item)}`),
        });
      } else {
        flattenJsonLeaves(item, nextPath, lines, out);
      }
    });
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        const stringValue = String(v);
        const lineNumber = findJsonKeyLine(lines, k, stringValue);
        const matchedLine = lineNumber ? lines[lineNumber - 1]?.text : undefined;
        out.push({
          keyPath: nextPath,
          leafKey: k,
          rawValue: v,
          stringValue,
          lineNumber,
          excerpt: sanitizeExcerpt(matchedLine ?? `"${k}": ${JSON.stringify(v)}`),
        });
      } else {
        flattenJsonLeaves(v, nextPath, lines, out);
      }
    }
  }
}

function parseWorkspaceFile(relativePath: string, content: string): ParsedWorkspaceFile {
  const rawLines = content.split(/\r?\n/);
  const lines: IndexedLine[] = [];
  let currentHeading: string | undefined;

  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i] ?? '';
    const headingMatch = /^(#{1,6}\s+.+)$/.exec(text.trim());
    if (headingMatch && headingMatch[1]) {
      currentHeading = sanitizeShort(headingMatch[1], 80);
    }
    lines.push({
      lineNumber: i + 1,
      text,
      heading: currentHeading,
    });
  }

  const isJson = relativePath.toLowerCase().endsWith('.json');
  const jsonLeaves: JsonLeaf[] = [];
  let jsonValid = true;
  let jsonError: string | undefined;
  let jsonErrorLine: number | undefined;

  if (isJson) {
    try {
      const parsed: unknown = JSON.parse(content);
      flattenJsonLeaves(parsed, '', lines, jsonLeaves);
    } catch (err) {
      jsonValid = false;
      jsonError = err instanceof Error ? err.message : String(err);
      jsonErrorLine = extractJsonErrorLine(content, jsonError);
    }
  }

  return {
    relativePath,
    content,
    lines,
    isJson,
    jsonValid,
    jsonError,
    jsonErrorLine,
    jsonLeaves,
    role: classifyFileRole(relativePath),
  };
}

function isActiveConfirmedHumanDecision(d: HumanDecisionRecord, nowMs: number): boolean {
  if (d.provenance !== 'human_verified') return false;
  if (!ACTIVE_CONFIRMED_DECISION_STATUSES.has(d.status)) return false;
  if (typeof d.supersededBy === 'string' && d.supersededBy.trim().length > 0) return false;
  if (typeof d.expiresAt === 'number' && Number.isFinite(d.expiresAt) && d.expiresAt <= nowMs) {
    return false;
  }
  return true;
}

function computeImpactId(parts: readonly (string | number | undefined)[]): string {
  const payload = parts.map((p) => (p === undefined ? '' : String(p))).join('|');
  const hash = crypto.createHash('sha256').update(payload).digest('hex').slice(0, 12);
  return `imp_${hash}`;
}

function detectSeatingPolarityInText(text: string): 'fixed_seating' | 'roundtable' | null {
  const hasFixed =
    findAffirmativeMatch(text, FIXED_SEATING_VENUE_RE) !== null ||
    findAffirmativeMatch(text, FIXED_SEATING_ADAPTED_INTERACTION_RE) !== null;
  const hasRoundtable = findAffirmativeMatch(text, ROUNDTABLE_RE) !== null;
  if (hasFixed && !hasRoundtable) return 'fixed_seating';
  if (hasRoundtable && !hasFixed) return 'roundtable';
  if (hasFixed && hasRoundtable) {
    // If both appear in one phrase like "圆桌改固定排椅", check which occurs later affirmatively.
    const fixedM = findAffirmativeMatch(text, FIXED_SEATING_VENUE_RE);
    const roundM = findAffirmativeMatch(text, ROUNDTABLE_RE);
    if (fixedM && (!roundM || fixedM.index > roundM.index)) return 'fixed_seating';
    if (roundM) return 'roundtable';
  }
  return null;
}

function detectBudgetPolarityInText(text: string): 'low' | 'premium' | null {
  const hasLow = findAffirmativeMatch(text, LOW_BUDGET_RE) !== null;
  const hasPremium = findAffirmativeMatch(text, PREMIUM_BUDGET_RE) !== null;
  if (hasLow && !hasPremium) return 'low';
  if (hasPremium && !hasLow) return 'premium';
  return null;
}

// ---------------------------------------------------------------------------
// Cross-File Time & Room Extraction (Rule 4: Agenda <-> Welcome Letter)
// ---------------------------------------------------------------------------

interface ExtractedScheduleAnchor {
  kind: 'start_time' | 'checkin_time' | 'room';
  normalizedValue: string;
  rawValue: string;
  relativePath: string;
  locationHint?: string;
  lineNumber?: number;
  excerpt: string;
  role: ParsedWorkspaceFile['role'];
}

function normalizeClockTime(hourStr: string, minStr = '00'): string | null {
  const h = Number(hourStr);
  const m = Number(minStr);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function normalizeRoomToken(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

const START_TIME_LINE_RE =
  /(?:活动(?:开始|时间)|正式开场|开场时间|沙龙时间|沙龙开始|start[\s_-]*time|event[\s_-]*time|begins?\s+at|starts?\s+at)/i;
const CHECKIN_TIME_LINE_RE =
  /(?:签到时间|开始签到|入场签到|签到|报到|check[\s_-]*in|doors?\s+open)/i;
const CLOCK_24H_RE = /\b([01]?\d|2[0-3]):([0-5]\d)\b/;
const ROOM_TEXT_RE =
  /(?:\b(?:Room|Hall)\s+[A-Z0-9][A-Z0-9-]*\b|(?:[A-Z]\d{2,4}|\d{3,4})\s*(?:号)?(?:会议室|报告厅|阶梯教室|多功能厅|教室|厅|室)|[A-Z]\s*(?:号)?(?:会议室|报告厅|厅))/i;

function extractTimeNearLabel(line: string, match: RegExpExecArray): { normalizedValue: string; rawValue: string } | null {
  const afterStart = match.index + match[0].length;
  const afterWindow = line.slice(afterStart, Math.min(line.length, afterStart + 24)).split(/[，,。；;]/)[0] ?? '';
  const afterM = CLOCK_24H_RE.exec(afterWindow);
  if (afterM && afterM[1] && afterM[2]) {
    const norm = normalizeClockTime(afterM[1], afterM[2]);
    if (norm) return { normalizedValue: norm, rawValue: afterM[0] };
  }
  const beforeChunk = line.slice(Math.max(0, match.index - 14), match.index);
  const beforeParts = beforeChunk.split(/[，,。；;]/);
  const beforeWindow = beforeParts[beforeParts.length - 1] ?? '';
  const beforeM = CLOCK_24H_RE.exec(beforeWindow);
  if (beforeM && beforeM[1] && beforeM[2]) {
    const norm = normalizeClockTime(beforeM[1], beforeM[2]);
    if (norm) return { normalizedValue: norm, rawValue: beforeM[0] };
  }
  return null;
}

function extractScheduleAnchors(file: ParsedWorkspaceFile): ExtractedScheduleAnchor[] {
  const out: ExtractedScheduleAnchor[] = [];

  if (file.isJson && file.jsonValid) {
    for (const leaf of file.jsonLeaves) {
      const k = leaf.leafKey.toLowerCase();
      if (/^(?:starttime|eventtime|openingtime|begintime)$/.test(k) && typeof leaf.rawValue === 'string') {
        const m = CLOCK_24H_RE.exec(leaf.rawValue);
        if (m && m[1] && m[2]) {
          const norm = normalizeClockTime(m[1], m[2]);
          if (norm) {
            out.push({
              kind: 'start_time',
              normalizedValue: norm,
              rawValue: m[0],
              relativePath: file.relativePath,
              locationHint: leaf.keyPath,
              lineNumber: leaf.lineNumber,
              excerpt: leaf.excerpt,
              role: file.role,
            });
          }
        }
      } else if (/^(?:checkintime|doorstime|registrationtime)$/.test(k) && typeof leaf.rawValue === 'string') {
        const m = CLOCK_24H_RE.exec(leaf.rawValue);
        if (m && m[1] && m[2]) {
          const norm = normalizeClockTime(m[1], m[2]);
          if (norm) {
            out.push({
              kind: 'checkin_time',
              normalizedValue: norm,
              rawValue: m[0],
              relativePath: file.relativePath,
              locationHint: leaf.keyPath,
              lineNumber: leaf.lineNumber,
              excerpt: leaf.excerpt,
              role: file.role,
            });
          }
        }
      } else if (/^(?:room|venueroom|hall|classroom|auditorium)$/.test(k) && typeof leaf.rawValue === 'string') {
        const trimmed = leaf.rawValue.trim();
        if (trimmed.length >= 1) {
          out.push({
            kind: 'room',
            normalizedValue: normalizeRoomToken(trimmed),
            rawValue: trimmed,
            relativePath: file.relativePath,
            locationHint: leaf.keyPath,
            lineNumber: leaf.lineNumber,
            excerpt: leaf.excerpt,
            role: file.role,
          });
        }
      }
    }
    return out;
  }

  for (const line of file.lines) {
    const trimmed = line.text.trim();
    if (!trimmed) continue;

    const startLabelMatch = START_TIME_LINE_RE.exec(trimmed);
    if (startLabelMatch) {
      const extracted = extractTimeNearLabel(trimmed, startLabelMatch);
      if (extracted) {
        out.push({
          kind: 'start_time',
          normalizedValue: extracted.normalizedValue,
          rawValue: extracted.rawValue,
          relativePath: file.relativePath,
          locationHint: line.heading,
          lineNumber: line.lineNumber,
          excerpt: sanitizeExcerpt(trimmed),
          role: file.role,
        });
      }
    }

    const checkInLabelMatch = CHECKIN_TIME_LINE_RE.exec(trimmed);
    if (checkInLabelMatch) {
      const extracted = extractTimeNearLabel(trimmed, checkInLabelMatch);
      if (extracted) {
        out.push({
          kind: 'checkin_time',
          normalizedValue: extracted.normalizedValue,
          rawValue: extracted.rawValue,
          relativePath: file.relativePath,
          locationHint: line.heading,
          lineNumber: line.lineNumber,
          excerpt: sanitizeExcerpt(trimmed),
          role: file.role,
        });
      }
    }

    const roomMatch = ROOM_TEXT_RE.exec(trimmed);
    if (roomMatch && roomMatch[0]) {
      const before = trimmed.slice(Math.max(0, roomMatch.index - 12), roomMatch.index);
      const after = trimmed.slice(roomMatch.index + roomMatch[0].length, roomMatch.index + roomMatch[0].length + 12);
      if (!PRECEDING_NEGATION_RE.test(before) && !FOLLOWING_REPLACED_RE.test(after)) {
        out.push({
          kind: 'room',
          normalizedValue: normalizeRoomToken(roomMatch[0]),
          rawValue: roomMatch[0].trim(),
          relativePath: file.relativePath,
          locationHint: line.heading,
          lineNumber: line.lineNumber,
          excerpt: sanitizeExcerpt(trimmed),
          role: file.role,
        });
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// 2. Core Decision Impact Analysis Engine (Codex §4)
// ---------------------------------------------------------------------------

export function analyzeDecisionImpact(opts: AnalyzeDecisionImpactOptions): DecisionImpactMap {
  if (!opts.mergeId || typeof opts.mergeId !== 'string') {
    throw new DecisionImpactError('INVALID_ARGUMENT', 'mergeId is required.');
  }
  const nowFn = opts.now ?? (() => Date.now());
  const computedAt = nowFn();

  const workspaceFiles: Record<string, string> = isSimulatedMergedWorkspace(opts.workspace)
    ? opts.workspace.files
    : { ...opts.workspace };
  const excludedFiles: SimulatedWorkspaceExcludedFile[] = [
    ...(isSimulatedMergedWorkspace(opts.workspace) ? opts.workspace.excludedFiles : []),
    ...(opts.excludedFiles ?? []),
  ];

  // Parse all workspace text files in deterministic sorted order.
  const sortedRelPaths = Object.keys(workspaceFiles).sort();
  const parsedFiles: ParsedWorkspaceFile[] = sortedRelPaths.map((rel) =>
    parseWorkspaceFile(rel, workspaceFiles[rel] ?? ''),
  );

  // Build prioritized active constraints (Codex P0-2: ONLY active confirmed human_verified decisions!).
  const activeConstraints: DecisionImpactMap['activeConstraints'] = [];
  const constraintSources: ActiveConstraintSource[] = [];

  if (opts.mergeInstruction && opts.mergeInstruction.trim().length > 0) {
    const summary = sanitizeShort(opts.mergeInstruction, 200);
    activeConstraints.push({
      id: 'merge_instruction',
      kind: 'merge_instruction',
      summary,
    });
    constraintSources.push({
      id: 'merge_instruction',
      kind: 'merge_instruction',
      summary,
      sourceKind: 'constraint_rule',
      priority: 100,
    });
  }

  const confirmedDecisions = (opts.activeDecisions ?? [])
    .filter((d) => isActiveConfirmedHumanDecision(d, computedAt))
    .slice()
    .sort((a, b) => (a.updatedAt ?? a.createdAt) - (b.updatedAt ?? b.createdAt));

  confirmedDecisions.forEach((d, idx) => {
    const summary = sanitizeShort(
      d.value && !d.summary.includes(d.value) ? `${d.summary} (${d.value})` : d.summary,
      200,
    );
    activeConstraints.push({
      id: d.decisionId,
      kind: 'human_decision',
      summary,
    });
    constraintSources.push({
      id: d.decisionId,
      kind: 'human_decision',
      summary,
      sourceKind: 'human_decision',
      priority: 200 + idx,
      decision: d,
    });
  });

  const sortedRevisions = (opts.revisions ?? [])
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt);

  sortedRevisions.forEach((rev, idx) => {
    const summary = sanitizeShort(rev.constraintText, 200);
    activeConstraints.push({
      id: rev.revisionId,
      kind: 'human_revision',
      summary,
    });
    constraintSources.push({
      id: rev.revisionId,
      kind: 'human_revision',
      summary,
      sourceKind: 'human_revision',
      priority: 300 + idx,
      revision: rev,
    });
  });

  // Track emitted items with dedup key `(ruleTag, relativePath, lineNumber ?? locationHint)`.
  const items: DecisionImpactItem[] = [];
  const dedupKeys = new Set<string>();
  const contradictedLineKeys = new Set<string>();
  const consumedConstraintIds = new Set<string>();

  const pushItem = (
    ruleTag: string,
    item: Omit<DecisionImpactItem, 'impactId'>,
  ): DecisionImpactItem | null => {
    const lineKey = `${item.relativePath}:${item.lineNumber ?? item.locationHint ?? '0'}`;
    const dedupKey = `${ruleTag}|${lineKey}|${item.status}`;
    if (dedupKeys.has(dedupKey)) return null;
    dedupKeys.add(dedupKey);

    if (item.status === 'contradiction') {
      contradictedLineKeys.add(lineKey);
    }

    const impactId = computeImpactId([
      ruleTag,
      item.sourceKind,
      item.relativePath,
      item.locationHint ?? '',
      item.lineNumber ?? '',
    ]);

    const fullItem: DecisionImpactItem = {
      impactId,
      sourceKind: item.sourceKind,
      ...(item.sourceId ? { sourceId: item.sourceId } : {}),
      sourceSummary: sanitizeShort(item.sourceSummary, 180),
      relativePath: item.relativePath,
      ...(item.locationHint ? { locationHint: sanitizeShort(item.locationHint, 100) } : {}),
      ...(typeof item.lineNumber === 'number' && Number.isInteger(item.lineNumber) && item.lineNumber >= 1
        ? { lineNumber: item.lineNumber }
        : {}),
      ...(item.excerpt ? { excerpt: sanitizeExcerpt(item.excerpt) } : {}),
      status: item.status,
      evidenceBasis: item.evidenceBasis,
      explanation: sanitizeShort(item.explanation, 280),
      ...(item.humanResolutionText
        ? { humanResolutionText: sanitizeShort(item.humanResolutionText, 180) }
        : {}),
    };
    items.push(fullItem);
    return fullItem;
  };

  // -------------------------------------------------------------------------
  // Rule 0: Deterministic JSON Syntax Check across ALL `.json` files
  // -------------------------------------------------------------------------
  for (const file of parsedFiles) {
    if (file.isJson && !file.jsonValid) {
      const errLine = file.jsonErrorLine;
      const badLineText = errLine ? file.lines[errLine - 1]?.text : file.lines[0]?.text;
      pushItem('json_syntax', {
        sourceKind: 'constraint_rule',
        sourceSummary: 'JSON 语法确定性校验',
        relativePath: file.relativePath,
        locationHint: errLine ? `line ${errLine}` : 'root',
        lineNumber: errLine,
        excerpt: badLineText ? sanitizeExcerpt(badLineText) : undefined,
        status: 'contradiction',
        evidenceBasis: 'deterministic_rule',
        explanation: `JSON 语法无效，无法解析：${sanitizeShort(file.jsonError ?? 'SyntaxError', 140)}`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Rule 2 (Budget & Refreshments) — run before seating preservation check
  // so budget contradictions are NEVER misclassified as `preserved_unaffected`.
  // -------------------------------------------------------------------------
  let activeBudgetDirective: {
    polarity: 'low' | 'premium';
    sourceKind: DecisionImpactItem['sourceKind'];
    sourceId?: string;
    sourceSummary: string;
  } | null = null;

  for (const src of constraintSources) {
    const isInlineTargeted = Boolean(src.revision?.targetImpactId || src.revision?.targetRelativePath);
    if (isInlineTargeted && activeBudgetDirective) continue;
    const polarity = detectBudgetPolarityInText(src.summary);
    if (polarity) {
      activeBudgetDirective = {
        polarity,
        sourceKind: src.sourceKind,
        sourceId: src.id,
        sourceSummary: src.summary,
      };
      consumedConstraintIds.add(src.id);
    }
  }

  // Fallback to JSON config (`budgetTier: "low"`, etc.) if no explicit constraint set budget polarity.
  if (!activeBudgetDirective) {
    for (const file of parsedFiles) {
      if (!file.isJson || !file.jsonValid) continue;
      for (const leaf of file.jsonLeaves) {
        if (/^(?:budgettier|budgetlevel|budgetmode|cateringtier|budget)$/i.test(leaf.leafKey)) {
          const val = leaf.stringValue.trim().toLowerCase();
          if (/^(?:low|basic|economy|tight|minimal|capped|低|基础|常规)$/.test(val)) {
            activeBudgetDirective = {
              polarity: 'low',
              sourceKind: 'cross_file_audit',
              sourceSummary: `${file.relativePath} (${leaf.keyPath} = ${leaf.stringValue})`,
            };
          } else if (/^(?:high|premium|luxury|vip|deluxe|高|高端|精致)$/.test(val)) {
            activeBudgetDirective = {
              polarity: 'premium',
              sourceKind: 'cross_file_audit',
              sourceSummary: `${file.relativePath} (${leaf.keyPath} = ${leaf.stringValue})`,
            };
          }
        }
      }
    }
  }

  // Numeric budget cap check across JSON files (e.g. `budgetCap` vs `estimatedCost`).
  let jsonBudgetCap: { value: number; file: string; keyPath: string } | null = null;
  for (const file of parsedFiles) {
    if (!file.isJson || !file.jsonValid) continue;
    for (const leaf of file.jsonLeaves) {
      if (/^(?:budgetcap|maxbudget|budgetlimit)$/i.test(leaf.leafKey) && typeof leaf.rawValue === 'number') {
        jsonBudgetCap = { value: leaf.rawValue, file: file.relativePath, keyPath: leaf.keyPath };
      }
    }
  }
  if (jsonBudgetCap) {
    for (const file of parsedFiles) {
      if (!file.isJson || !file.jsonValid) continue;
      for (const leaf of file.jsonLeaves) {
        if (/^(?:estimatedcost|totalcost|cateringcost|actualcost)$/i.test(leaf.leafKey) && typeof leaf.rawValue === 'number') {
          if (leaf.rawValue > jsonBudgetCap.value) {
            pushItem('budget_numeric_cap', {
              sourceKind: 'cross_file_audit',
              sourceSummary: `${jsonBudgetCap.file} (${jsonBudgetCap.keyPath} = ${jsonBudgetCap.value})`,
              relativePath: file.relativePath,
              locationHint: leaf.keyPath,
              lineNumber: leaf.lineNumber,
              excerpt: leaf.excerpt,
              status: 'contradiction',
              evidenceBasis: 'deterministic_rule',
              explanation: `${leaf.keyPath} (${leaf.rawValue}) 超出预算上限 ${jsonBudgetCap.value}（来源：${jsonBudgetCap.file}）。`,
            });
          }
        }
      }
    }
  }

  // Resolve seating polarity early too so we know whether a seating revision is active
  // (needed to classify unaffected tea-break lines cleanly).
  let activeSeatingDirective: {
    polarity: 'fixed_seating' | 'roundtable';
    sourceKind: DecisionImpactItem['sourceKind'];
    sourceId?: string;
    sourceSummary: string;
    isRevision: boolean;
  } | null = null;

  for (const src of constraintSources) {
    // Targeted inline edits (e.g. rewriting one sentence in plan.md) do not overwrite a global seating directive.
    const isInlineTargeted = Boolean(src.revision?.targetImpactId || src.revision?.targetRelativePath);
    if (isInlineTargeted && activeSeatingDirective) continue;
    const polarity = detectSeatingPolarityInText(src.summary);
    if (polarity) {
      activeSeatingDirective = {
        polarity,
        sourceKind: src.sourceKind,
        sourceId: src.id,
        sourceSummary: src.summary,
        isRevision: src.kind === 'human_revision',
      };
      consumedConstraintIds.add(src.id);
    }
  }

  if (!activeSeatingDirective) {
    for (const file of parsedFiles) {
      if (!file.isJson || !file.jsonValid) continue;
      for (const leaf of file.jsonLeaves) {
        if (/^(?:seating|seatingformat|seatingtype|venuelayout|layout|roomlayout)$/i.test(leaf.leafKey)) {
          const polarity = detectSeatingPolarityInText(leaf.stringValue);
          if (polarity) {
            activeSeatingDirective = {
              polarity,
              sourceKind: 'cross_file_audit',
              sourceSummary: `${file.relativePath} (${leaf.keyPath} = ${leaf.stringValue})`,
              isRevision: false,
            };
          }
        }
      }
    }
  }

  if (activeBudgetDirective) {
    let observedBudgetEvidence = false;
    for (const file of parsedFiles) {
      if (file.isJson && file.jsonValid) {
        for (const leaf of file.jsonLeaves) {
          const isBudgetKey = /^(?:budgettier|budgetlevel|budgetmode|cateringtier|catering|refreshments|coffee|beverage|teabreak)$/i.test(
            leaf.leafKey,
          );
          if (!isBudgetKey && !LUXURY_REFRESHMENTS_RE.test(leaf.stringValue) && !STANDARD_REFRESHMENTS_RE.test(leaf.stringValue)) {
            continue;
          }
          observedBudgetEvidence = true;
          const valLower = leaf.stringValue.trim().toLowerCase();
          if (activeBudgetDirective.polarity === 'low') {
            const isLuxury =
              findAffirmativeMatch(leaf.stringValue, LUXURY_REFRESHMENTS_RE) !== null ||
              (isBudgetKey && /^(?:high|premium|luxury|artisan|vip|deluxe|高|高端|精致)$/.test(valLower));
            if (isLuxury) {
              pushItem('budget_refreshments', {
                sourceKind: activeBudgetDirective.sourceKind,
                sourceId: activeBudgetDirective.sourceId,
                sourceSummary: activeBudgetDirective.sourceSummary,
                relativePath: file.relativePath,
                locationHint: leaf.keyPath,
                lineNumber: leaf.lineNumber,
                excerpt: leaf.excerpt,
                status: 'contradiction',
                evidenceBasis: 'deterministic_rule',
                explanation: `与低预算约束（${activeBudgetDirective.sourceSummary}）冲突：${leaf.keyPath} 配置了高成本茶歇/规格“${leaf.stringValue}”。`,
              });
            } else {
              pushItem('budget_refreshments', {
                sourceKind: activeBudgetDirective.sourceKind,
                sourceId: activeBudgetDirective.sourceId,
                sourceSummary: activeBudgetDirective.sourceSummary,
                relativePath: file.relativePath,
                locationHint: leaf.keyPath,
                lineNumber: leaf.lineNumber,
                excerpt: leaf.excerpt,
                status: 'aligned',
                evidenceBasis: 'exact_quote',
                explanation: `${leaf.keyPath} 与当前低预算约束保持一致。`,
              });
            }
          } else {
            // Premium budget requested, check if config still locks low budget.
            if (isBudgetKey && /^(?:low|basic|economy|minimal|低|基础)$/.test(valLower)) {
              pushItem('budget_refreshments', {
                sourceKind: activeBudgetDirective.sourceKind,
                sourceId: activeBudgetDirective.sourceId,
                sourceSummary: activeBudgetDirective.sourceSummary,
                relativePath: file.relativePath,
                locationHint: leaf.keyPath,
                lineNumber: leaf.lineNumber,
                excerpt: leaf.excerpt,
                status: 'contradiction',
                evidenceBasis: 'deterministic_rule',
                explanation: `与当前预算升级约束（${activeBudgetDirective.sourceSummary}）冲突：${leaf.keyPath} 仍为“${leaf.stringValue}”。`,
              });
            }
          }
        }
        continue;
      }

      if (file.isJson) continue; // invalid JSON already reported

      for (const line of file.lines) {
        const trimmed = line.text.trim();
        if (!trimmed) continue;

        if (activeBudgetDirective.polarity === 'low') {
          const luxMatch = findAffirmativeMatch(trimmed, LUXURY_REFRESHMENTS_RE);
          if (luxMatch) {
            observedBudgetEvidence = true;
            pushItem('budget_refreshments', {
              sourceKind: activeBudgetDirective.sourceKind,
              sourceId: activeBudgetDirective.sourceId,
              sourceSummary: activeBudgetDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: line.heading,
              lineNumber: line.lineNumber,
              excerpt: sanitizeExcerpt(trimmed),
              status: 'contradiction',
              evidenceBasis: 'deterministic_rule',
              explanation: `与低预算约束（${activeBudgetDirective.sourceSummary}）冲突：出现高成本茶歇项“${luxMatch[0]}”。`,
            });
            continue;
          }

          const stdMatch =
            findAffirmativeMatch(trimmed, STANDARD_REFRESHMENTS_RE) ??
            findAffirmativeMatch(trimmed, LOW_BUDGET_RE);
          if (stdMatch) {
            observedBudgetEvidence = true;
            // If this is a tea-break entry in a budget file and a seating revision is active,
            // let Rule 1 tag it as `preserved_unaffected` so unaffected tea-break items stay clearly marked.
            const isUnaffectedTeaBreakDuringSeatingRevision =
              activeSeatingDirective?.isRevision &&
              (file.role === 'budget' || /茶歇|茶水|瓶装水|点心|refreshment|tea[\s_-]*break/i.test(trimmed));
            if (!isUnaffectedTeaBreakDuringSeatingRevision) {
              pushItem('budget_refreshments', {
                sourceKind: activeBudgetDirective.sourceKind,
                sourceId: activeBudgetDirective.sourceId,
                sourceSummary: activeBudgetDirective.sourceSummary,
                relativePath: file.relativePath,
                locationHint: line.heading,
                lineNumber: line.lineNumber,
                excerpt: sanitizeExcerpt(trimmed),
                status: 'aligned',
                evidenceBasis: 'exact_quote',
                explanation: `符合低预算约束（命中“${stdMatch[0]}”）。`,
              });
            }
          }
        }
      }
    }

    if (!observedBudgetEvidence && activeBudgetDirective.sourceKind !== 'cross_file_audit') {
      pushItem('budget_refreshments_missing', {
        sourceKind: activeBudgetDirective.sourceKind,
        sourceId: activeBudgetDirective.sourceId,
        sourceSummary: activeBudgetDirective.sourceSummary,
        relativePath: '(workspace)',
        locationHint: 'budget / refreshments',
        status: 'unknown',
        evidenceBasis: 'deterministic_rule',
        explanation: '材料不足：当前模拟合并工作区未找到预算或茶歇相关文本，无法确认预算约束是否满足。',
      });
    }
  }

  // -------------------------------------------------------------------------
  // Rule 1: Venue / Seating & Interaction Format (+ Unaffected Preservation)
  // -------------------------------------------------------------------------
  if (activeSeatingDirective) {
    for (const file of parsedFiles) {
      if (file.isJson && file.jsonValid) {
        for (const leaf of file.jsonLeaves) {
          const isSeatingKey = /^(?:seating|seatingformat|seatingtype|venuelayout|layout|roomlayout|interaction|interactionformat)$/i.test(
            leaf.leafKey,
          );
          if (!isSeatingKey && !ROUNDTABLE_RE.test(leaf.stringValue) && !FIXED_SEATING_VENUE_RE.test(leaf.stringValue)) {
            continue;
          }
          if (activeSeatingDirective.polarity === 'fixed_seating') {
            const roundM = findAffirmativeMatch(leaf.stringValue, ROUNDTABLE_RE);
            if (roundM) {
              pushItem('seating_format', {
                sourceKind: activeSeatingDirective.sourceKind,
                sourceId: activeSeatingDirective.sourceId,
                sourceSummary: activeSeatingDirective.sourceSummary,
                relativePath: file.relativePath,
                locationHint: leaf.keyPath,
                lineNumber: leaf.lineNumber,
                excerpt: leaf.excerpt,
                status: 'contradiction',
                evidenceBasis: 'deterministic_rule',
                explanation: `与固定排椅约束（${activeSeatingDirective.sourceSummary}）冲突：${leaf.keyPath} 仍为“${leaf.stringValue}”。`,
              });
            } else if (
              findAffirmativeMatch(leaf.stringValue, FIXED_SEATING_VENUE_RE) ||
              findAffirmativeMatch(leaf.stringValue, FIXED_SEATING_ADAPTED_INTERACTION_RE)
            ) {
              pushItem('seating_format', {
                sourceKind: activeSeatingDirective.sourceKind,
                sourceId: activeSeatingDirective.sourceId,
                sourceSummary: activeSeatingDirective.sourceSummary,
                relativePath: file.relativePath,
                locationHint: leaf.keyPath,
                lineNumber: leaf.lineNumber,
                excerpt: leaf.excerpt,
                status: 'aligned',
                evidenceBasis: 'exact_quote',
                explanation: `${leaf.keyPath} 已与固定排椅/排椅互动约束对齐。`,
              });
            }
          } else {
            const fixedM = findAffirmativeMatch(leaf.stringValue, FIXED_SEATING_VENUE_RE);
            if (fixedM) {
              pushItem('seating_format', {
                sourceKind: activeSeatingDirective.sourceKind,
                sourceId: activeSeatingDirective.sourceId,
                sourceSummary: activeSeatingDirective.sourceSummary,
                relativePath: file.relativePath,
                locationHint: leaf.keyPath,
                lineNumber: leaf.lineNumber,
                excerpt: leaf.excerpt,
                status: 'contradiction',
                evidenceBasis: 'deterministic_rule',
                explanation: `与圆桌互动约束（${activeSeatingDirective.sourceSummary}）冲突：${leaf.keyPath} 为“${leaf.stringValue}”。`,
              });
            } else if (findAffirmativeMatch(leaf.stringValue, ROUNDTABLE_RE)) {
              pushItem('seating_format', {
                sourceKind: activeSeatingDirective.sourceKind,
                sourceId: activeSeatingDirective.sourceId,
                sourceSummary: activeSeatingDirective.sourceSummary,
                relativePath: file.relativePath,
                locationHint: leaf.keyPath,
                lineNumber: leaf.lineNumber,
                excerpt: leaf.excerpt,
                status: 'aligned',
                evidenceBasis: 'exact_quote',
                explanation: `${leaf.keyPath} 与圆桌互动约束一致。`,
              });
            }
          }
        }
        continue;
      }

      if (file.isJson) continue;

      for (const line of file.lines) {
        const trimmed = line.text.trim();
        if (!trimmed) continue;

        if (activeSeatingDirective.polarity === 'fixed_seating') {
          const roundM = findAffirmativeMatch(trimmed, ROUNDTABLE_RE);
          if (roundM) {
            pushItem('seating_format', {
              sourceKind: activeSeatingDirective.sourceKind,
              sourceId: activeSeatingDirective.sourceId,
              sourceSummary: activeSeatingDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: line.heading,
              lineNumber: line.lineNumber,
              excerpt: sanitizeExcerpt(trimmed),
              status: 'contradiction',
              evidenceBasis: 'deterministic_rule',
              explanation: `与当前座位约束（${activeSeatingDirective.sourceSummary}）冲突：检测到“${roundM[0]}”，固定排椅场地需重看并改写互动方式。`,
            });
            continue;
          }

          const fixedM =
            findAffirmativeMatch(trimmed, FIXED_SEATING_ADAPTED_INTERACTION_RE) ??
            findAffirmativeMatch(trimmed, FIXED_SEATING_VENUE_RE);
          if (fixedM) {
            pushItem('seating_format', {
              sourceKind: activeSeatingDirective.sourceKind,
              sourceId: activeSeatingDirective.sourceId,
              sourceSummary: activeSeatingDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: line.heading,
              lineNumber: line.lineNumber,
              excerpt: sanitizeExcerpt(trimmed),
              status: 'aligned',
              evidenceBasis: 'exact_quote',
              explanation: `已与固定排椅约束对齐（命中“${fixedM[0]}”）。`,
            });
            continue;
          }
        } else {
          // Active directive is roundtable
          const fixedM = findAffirmativeMatch(trimmed, FIXED_SEATING_VENUE_RE);
          if (fixedM) {
            pushItem('seating_format', {
              sourceKind: activeSeatingDirective.sourceKind,
              sourceId: activeSeatingDirective.sourceId,
              sourceSummary: activeSeatingDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: line.heading,
              lineNumber: line.lineNumber,
              excerpt: sanitizeExcerpt(trimmed),
              status: 'contradiction',
              evidenceBasis: 'deterministic_rule',
              explanation: `与圆桌互动约束（${activeSeatingDirective.sourceSummary}）冲突：检测到“${fixedM[0]}”。`,
            });
            continue;
          }
          const roundM = findAffirmativeMatch(trimmed, ROUNDTABLE_RE);
          if (roundM) {
            pushItem('seating_format', {
              sourceKind: activeSeatingDirective.sourceKind,
              sourceId: activeSeatingDirective.sourceId,
              sourceSummary: activeSeatingDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: line.heading,
              lineNumber: line.lineNumber,
              excerpt: sanitizeExcerpt(trimmed),
              status: 'aligned',
              evidenceBasis: 'exact_quote',
              explanation: `与圆桌互动约束保持一致（命中“${roundM[0]}”）。`,
            });
            continue;
          }
        }

        // Preserve unaffected tea-break / budget items explicitly (Codex §4: "预算表里不受影响的茶歇条目留在原处")
        if (
          !trimmed.startsWith('#') &&
          (file.role === 'budget' || /茶歇|tea[\s_-]*break|refreshment/i.test(trimmed)) &&
          BUDGET_OR_TEABREAK_LINE_RE.test(trimmed)
        ) {
          const lineKey = `${file.relativePath}:${line.lineNumber}`;
          if (!contradictedLineKeys.has(lineKey)) {
            pushItem('seating_unaffected_preserve', {
              sourceKind: activeSeatingDirective.sourceKind,
              sourceId: activeSeatingDirective.sourceId,
              sourceSummary: activeSeatingDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: line.heading,
              lineNumber: line.lineNumber,
              excerpt: sanitizeExcerpt(trimmed),
              status: 'preserved_unaffected',
              evidenceBasis: 'deterministic_rule',
              explanation: '不受座位形式变更影响的预算/茶歇条目，保持原处不动。',
            });
          }
        }
      }
    }
  } else {
    // No explicit constraint or JSON seating key: still detect cross-file Markdown contradiction!
    const fixedHits: Array<{ file: ParsedWorkspaceFile; line: IndexedLine; term: string }> = [];
    const roundHits: Array<{ file: ParsedWorkspaceFile; line: IndexedLine; term: string }> = [];
    for (const file of parsedFiles) {
      if (file.isJson) continue;
      for (const line of file.lines) {
        const fM = findAffirmativeMatch(line.text, FIXED_SEATING_VENUE_RE);
        if (fM) fixedHits.push({ file, line, term: fM[0] });
        const rM = findAffirmativeMatch(line.text, ROUNDTABLE_RE);
        if (rM) roundHits.push({ file, line, term: rM[0] });
      }
    }
    if (fixedHits.length > 0 && roundHits.length > 0) {
      const anchor = fixedHits[0]!;
      for (const hit of roundHits) {
        pushItem('seating_cross_file', {
          sourceKind: 'cross_file_audit',
          sourceSummary: `${anchor.file.relativePath} 出现“${anchor.term}”`,
          relativePath: hit.file.relativePath,
          locationHint: hit.line.heading,
          lineNumber: hit.line.lineNumber,
          excerpt: sanitizeExcerpt(hit.line.text),
          status: 'contradiction',
          evidenceBasis: 'deterministic_rule',
          explanation: `跨文件座位形式矛盾：${anchor.file.relativePath} 写明“${anchor.term}”，而本处仍写有“${hit.term}”。`,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 3: Live Coding / Hands-On Technical Session & Equipment Checklist
  // -------------------------------------------------------------------------
  let activeLiveCodingDirective: {
    sourceKind: DecisionImpactItem['sourceKind'];
    sourceId?: string;
    sourceSummary: string;
    explicitlyRequired: boolean;
  } | null = null;

  for (const src of constraintSources) {
    if (findAffirmativeMatch(src.summary, LIVE_CODING_RE)) {
      activeLiveCodingDirective = {
        sourceKind: src.sourceKind,
        sourceId: src.id,
        sourceSummary: src.summary,
        explicitlyRequired: true,
      };
      consumedConstraintIds.add(src.id);
    }
  }

  // Also detect Live Coding present directly in workspace files (agenda/plan).
  const liveCodingFileHits: Array<{ file: ParsedWorkspaceFile; line: IndexedLine; term: string }> = [];
  for (const file of parsedFiles) {
    if (file.isJson && file.jsonValid) {
      for (const leaf of file.jsonLeaves) {
        if (/livecoding/i.test(leaf.leafKey) && (leaf.rawValue === true || findAffirmativeMatch(leaf.stringValue, LIVE_CODING_RE))) {
          if (!activeLiveCodingDirective) {
            activeLiveCodingDirective = {
              sourceKind: 'cross_file_audit',
              sourceSummary: `${file.relativePath} (${leaf.keyPath} = ${leaf.stringValue})`,
              explicitlyRequired: false,
            };
          }
        }
      }
      continue;
    }
    if (file.isJson) continue;
    for (const line of file.lines) {
      const m = findAffirmativeMatch(line.text, LIVE_CODING_RE);
      if (m) {
        liveCodingFileHits.push({ file, line, term: m[0] });
      }
    }
  }

  if (!activeLiveCodingDirective && liveCodingFileHits.length > 0) {
    const firstHit = liveCodingFileHits[0]!;
    activeLiveCodingDirective = {
      sourceKind: 'cross_file_audit',
      sourceSummary: `${firstHit.file.relativePath} 含“${firstHit.term}”环节`,
      explicitlyRequired: false,
    };
  }

  if (activeLiveCodingDirective) {
    // 3a. Confirm Live Coding presence in agenda/plan when explicitly requested.
    if (liveCodingFileHits.length > 0) {
      for (const hit of liveCodingFileHits) {
        pushItem('live_coding_presence', {
          sourceKind: activeLiveCodingDirective.sourceKind,
          sourceId: activeLiveCodingDirective.sourceId,
          sourceSummary: activeLiveCodingDirective.sourceSummary,
          relativePath: hit.file.relativePath,
          locationHint: hit.line.heading,
          lineNumber: hit.line.lineNumber,
          excerpt: sanitizeExcerpt(hit.line.text),
          status: 'aligned',
          evidenceBasis: 'exact_quote',
          explanation: `工作区已保留现场编程环节（命中“${hit.term}”）。`,
        });
      }
    } else if (activeLiveCodingDirective.explicitlyRequired) {
      pushItem('live_coding_missing_agenda', {
        sourceKind: activeLiveCodingDirective.sourceKind,
        sourceId: activeLiveCodingDirective.sourceId,
        sourceSummary: activeLiveCodingDirective.sourceSummary,
        relativePath: '(workspace)',
        locationHint: 'agenda / plan',
        status: 'needs_review',
        evidenceBasis: 'deterministic_rule',
        explanation: `活跃约束要求保留现场编程（Live Coding），但模拟合并工作区中未检出对应议程条目。`,
      });
    }

    // 3b. Check equipment & demo capability across all files.
    let hasDisplaySupport = false;
    let hasPowerSupport = false;
    let hasNetworkSupport = false;
    let hasGeneralEquipmentSupport = false;
    let equipmentContradictionFound = false;

    for (const file of parsedFiles) {
      if (file.isJson && file.jsonValid) {
        for (const leaf of file.jsonLeaves) {
          const k = leaf.leafKey.toLowerCase();
          const isEquipKey = /(?:projector|hdmi|screen|display|power|outlet|wifi|network|internet|demo|av|microphone|equipment)/.test(k);
          if (!isEquipKey) continue;

          const isNegative =
            leaf.rawValue === false ||
            /^(?:none|false|unavailable|disabled|no|无|不支持|缺少)$/i.test(leaf.stringValue.trim()) ||
            findAffirmativeMatch(leaf.stringValue, EQUIPMENT_CONTRADICTION_RE) !== null;

          if (isNegative) {
            equipmentContradictionFound = true;
            pushItem('live_coding_equipment', {
              sourceKind: activeLiveCodingDirective.sourceKind,
              sourceId: activeLiveCodingDirective.sourceId,
              sourceSummary: activeLiveCodingDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: leaf.keyPath,
              lineNumber: leaf.lineNumber,
              excerpt: leaf.excerpt,
              status: 'contradiction',
              evidenceBasis: 'deterministic_rule',
              explanation: `与现场编程（Live Coding）要求冲突：${leaf.keyPath} 标记为“${leaf.stringValue}”，缺少必要演示硬件支持。`,
            });
          } else {
            if (/projector|hdmi|screen|display/.test(k) || EQUIP_DISPLAY_RE.test(leaf.stringValue)) hasDisplaySupport = true;
            if (/power|outlet/.test(k) || EQUIP_POWER_RE.test(leaf.stringValue)) hasPowerSupport = true;
            if (/wifi|network|internet/.test(k) || EQUIP_NETWORK_RE.test(leaf.stringValue)) hasNetworkSupport = true;
            hasGeneralEquipmentSupport = true;
            pushItem('live_coding_equipment', {
              sourceKind: activeLiveCodingDirective.sourceKind,
              sourceId: activeLiveCodingDirective.sourceId,
              sourceSummary: activeLiveCodingDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: leaf.keyPath,
              lineNumber: leaf.lineNumber,
              excerpt: leaf.excerpt,
              status: 'aligned',
              evidenceBasis: 'exact_quote',
              explanation: `设备配置 ${leaf.keyPath} 支持现场编程演示。`,
            });
          }
        }
        continue;
      }

      if (file.isJson) continue;

      for (const line of file.lines) {
        const trimmed = line.text.trim();
        if (!trimmed) continue;

        const negM = findAffirmativeMatch(trimmed, EQUIPMENT_CONTRADICTION_RE);
        if (negM) {
          equipmentContradictionFound = true;
          pushItem('live_coding_equipment', {
            sourceKind: activeLiveCodingDirective.sourceKind,
            sourceId: activeLiveCodingDirective.sourceId,
            sourceSummary: activeLiveCodingDirective.sourceSummary,
            relativePath: file.relativePath,
            locationHint: line.heading,
            lineNumber: line.lineNumber,
            excerpt: sanitizeExcerpt(trimmed),
            status: 'contradiction',
            evidenceBasis: 'deterministic_rule',
            explanation: `与现场编程（Live Coding）要求冲突：检测到“${negM[0]}”。`,
          });
          continue;
        }

        const matchedDisp = findAffirmativeMatch(trimmed, EQUIP_DISPLAY_RE);
        const matchedPow = findAffirmativeMatch(trimmed, EQUIP_POWER_RE);
        const matchedNet = findAffirmativeMatch(trimmed, EQUIP_NETWORK_RE);
        const matchedAudio = findAffirmativeMatch(trimmed, EQUIP_AUDIO_DEMO_RE);

        if (matchedDisp || matchedPow || matchedNet || matchedAudio) {
          if (matchedDisp) hasDisplaySupport = true;
          if (matchedPow) hasPowerSupport = true;
          if (matchedNet) hasNetworkSupport = true;
          hasGeneralEquipmentSupport = true;
          if (!trimmed.startsWith('#')) {
            pushItem('live_coding_equipment', {
              sourceKind: activeLiveCodingDirective.sourceKind,
              sourceId: activeLiveCodingDirective.sourceId,
              sourceSummary: activeLiveCodingDirective.sourceSummary,
              relativePath: file.relativePath,
              locationHint: line.heading,
              lineNumber: line.lineNumber,
              excerpt: sanitizeExcerpt(trimmed),
              status: 'aligned',
              evidenceBasis: 'exact_quote',
              explanation: '已核实支持现场编程的场地设备项。',
            });
          }
        }
      }
    }

    // 3c. Honest insufficiency disclosure (`unknown`) when equipment material is missing!
    const confirmedCategories = [hasDisplaySupport, hasPowerSupport, hasNetworkSupport].filter(Boolean).length;
    if (!equipmentContradictionFound) {
      if (!hasGeneralEquipmentSupport) {
        pushItem('live_coding_equipment_unknown', {
          sourceKind: activeLiveCodingDirective.sourceKind,
          sourceId: activeLiveCodingDirective.sourceId,
          sourceSummary: activeLiveCodingDirective.sourceSummary,
          relativePath: '(workspace)',
          locationHint: 'equipment / AV checklist',
          status: 'unknown',
          evidenceBasis: 'deterministic_rule',
          explanation:
            '材料不足：工作区未找到现场编程所需的场地设备清单（投影/HDMI、电源插座、网络/Wi-Fi），无法确认设备是否齐备。',
        });
      } else if (confirmedCategories < 2) {
        const missingParts: string[] = [];
        if (!hasDisplaySupport) missingParts.push('投影/HDMI 投屏');
        if (!hasPowerSupport) missingParts.push('电源/插座');
        if (!hasNetworkSupport) missingParts.push('网络/Wi-Fi');
        pushItem('live_coding_equipment_unknown', {
          sourceKind: activeLiveCodingDirective.sourceKind,
          sourceId: activeLiveCodingDirective.sourceId,
          sourceSummary: activeLiveCodingDirective.sourceSummary,
          relativePath: '(workspace)',
          locationHint: 'equipment / AV checklist',
          status: 'unknown',
          evidenceBasis: 'deterministic_rule',
          explanation: `材料不足：现场编程设备清单缺少对 ${missingParts.join('、')} 的确认信息，请人工补充核实。`,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 4: Agenda <-> Welcome Letter Cross-File Consistency (Start Time & Room)
  // -------------------------------------------------------------------------
  const allAnchors: ExtractedScheduleAnchor[] = [];
  for (const file of parsedFiles) {
    allAnchors.push(...extractScheduleAnchors(file));
  }

  const checkAnchorConsistency = (kind: ExtractedScheduleAnchor['kind'], label: string): void => {
    const anchors = allAnchors.filter((a) => a.kind === kind);
    if (anchors.length < 2) return;
    const distinctFiles = new Set(anchors.map((a) => a.relativePath));
    if (distinctFiles.size < 2) return;

    // Choose authoritative reference: prefer config -> agenda -> other -> welcome.
    const roleRank: Record<ParsedWorkspaceFile['role'], number> = {
      config: 1,
      agenda: 2,
      equipment: 3,
      budget: 4,
      other: 5,
      welcome: 6,
    };
    const sorted = anchors
      .slice()
      .sort((a, b) => roleRank[a.role] - roleRank[b.role] || a.relativePath.localeCompare(b.relativePath));
    const canonical = sorted[0]!;

    for (let i = 1; i < sorted.length; i++) {
      const candidate = sorted[i]!;
      if (candidate.relativePath === canonical.relativePath) continue;
      if (candidate.normalizedValue !== canonical.normalizedValue) {
        pushItem(`cross_file_${kind}`, {
          sourceKind: 'cross_file_audit',
          sourceSummary: `${canonical.relativePath} ${label}为 ${canonical.rawValue}`,
          relativePath: candidate.relativePath,
          locationHint: candidate.locationHint,
          lineNumber: candidate.lineNumber,
          excerpt: candidate.excerpt,
          status: 'contradiction',
          evidenceBasis: 'deterministic_rule',
          explanation: `跨文件${label}不一致：${canonical.relativePath} 写明“${canonical.rawValue}”，但 ${candidate.relativePath} 写为“${candidate.rawValue}”。`,
        });
      } else if (candidate.role === 'welcome' || canonical.role === 'welcome') {
        pushItem(`cross_file_${kind}`, {
          sourceKind: 'cross_file_audit',
          sourceSummary: `${canonical.relativePath} ${label}为 ${canonical.rawValue}`,
          relativePath: candidate.relativePath,
          locationHint: candidate.locationHint,
          lineNumber: candidate.lineNumber,
          excerpt: candidate.excerpt,
          status: 'aligned',
          evidenceBasis: 'exact_quote',
          explanation: `${candidate.relativePath} 与 ${canonical.relativePath} 的${label}保持一致（${candidate.rawValue}）。`,
        });
      }
    }
  };

  checkAnchorConsistency('start_time', '开场时间');
  checkAnchorConsistency('checkin_time', '签到时间');
  checkAnchorConsistency('room', '场地房间');

  // -------------------------------------------------------------------------
  // Rule 5: General Active Confirmed Human Decisions & Custom Revisions
  // -------------------------------------------------------------------------
  for (const src of constraintSources) {
    if (consumedConstraintIds.has(src.id)) continue;
    if (src.kind === 'merge_instruction') continue;

    // Inline targeted revisions are linked in Step 6 below rather than duplicating generic alerts.
    if (src.revision && (src.revision.targetImpactId || src.revision.targetReplacementText)) {
      continue;
    }

    const tokens: string[] = [];
    if (src.decision?.value && src.decision.value.trim().length >= 2) {
      tokens.push(src.decision.value.trim());
    }
    const quotedRe = /[“"「'`]([^”"」'`]{2,40})[”"」'`]/g;
    let qm: RegExpExecArray | null;
    while ((qm = quotedRe.exec(src.summary)) !== null) {
      if (qm[1] && !tokens.includes(qm[1].trim())) {
        tokens.push(qm[1].trim());
      }
    }

    const targetRel =
      src.decision?.targetObject && workspaceFiles[src.decision.targetObject] !== undefined
        ? src.decision.targetObject
        : undefined;

    if (tokens.length > 0) {
      let matchedAny = false;
      const filesToScan = targetRel
        ? parsedFiles.filter((f) => f.relativePath === targetRel)
        : parsedFiles;

      for (const file of filesToScan) {
        for (const line of file.lines) {
          const hitToken = tokens.find((tok) => line.text.toLowerCase().includes(tok.toLowerCase()));
          if (hitToken) {
            matchedAny = true;
            pushItem(`general_constraint_${src.id}`, {
              sourceKind: src.sourceKind,
              sourceId: src.id,
              sourceSummary: src.summary,
              relativePath: file.relativePath,
              locationHint: line.heading,
              lineNumber: line.lineNumber,
              excerpt: sanitizeExcerpt(line.text),
              status: 'aligned',
              evidenceBasis: 'exact_quote',
              explanation: `已命中确认约束关键字“${hitToken}”。`,
            });
            break;
          }
        }
      }

      if (!matchedAny) {
        pushItem(`general_constraint_missing_${src.id}`, {
          sourceKind: src.sourceKind,
          sourceId: src.id,
          sourceSummary: src.summary,
          relativePath: targetRel ?? '(workspace)',
          locationHint: targetRel ? 'file_content' : 'workspace_scan',
          status: 'needs_review',
          evidenceBasis: 'deterministic_rule',
          explanation: `未在${targetRel ? ` ${targetRel} ` : '当前工作区'}找到约束期望值“${tokens.join(' / ')}”，需人工复核。`,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 6: Attach Mid-Flight Human Inline Resolutions (`humanResolutionText`)
  // -------------------------------------------------------------------------
  const inlineRevisions = sortedRevisions.filter(
    (r) => Boolean(r.targetImpactId || (r.targetRelativePath && r.targetReplacementText)),
  );

  for (const rev of inlineRevisions) {
    const replacement = rev.targetReplacementText
      ? sanitizeShort(rev.targetReplacementText, 180)
      : sanitizeShort(rev.constraintText, 180);

    // 6a. Exact targetImpactId match
    let matchedItem = rev.targetImpactId
      ? items.find((item) => item.impactId === rev.targetImpactId)
      : undefined;

    // 6b. Fallback match by targetRelativePath: prefer an aligned line that already contains replacement text,
    //     otherwise match the first contradiction/needs_review item in that file.
    if (!matchedItem && rev.targetRelativePath) {
      const normTarget = tryNormalizeHintRelativePath(rev.targetRelativePath);
      matchedItem =
        items.find(
          (item) =>
            item.relativePath === normTarget &&
            item.status === 'aligned' &&
            item.excerpt &&
            item.excerpt.includes(replacement),
        ) ??
        items.find(
          (item) =>
            item.relativePath === normTarget &&
            (item.status === 'contradiction' || item.status === 'needs_review'),
        );
    }

    if (matchedItem) {
      matchedItem.humanResolutionText = replacement;
      if (matchedItem.status === 'contradiction') {
        // Honest status: file text STILL contains the contradicted sentence until applied -> `needs_review` (pending apply),
        // NEVER falsely claiming `aligned` while the contradicted sentence remains in the simulated workspace!
        const fileContent = workspaceFiles[matchedItem.relativePath] ?? '';
        if (rev.targetReplacementText && fileContent.includes(rev.targetReplacementText) && !matchedItem.excerpt?.match(ROUNDTABLE_RE)) {
          matchedItem.status = 'aligned';
          matchedItem.explanation = sanitizeShort(
            `已按人给出的行内改写“${replacement}”完成对齐。`,
            280,
          );
        } else {
          matchedItem.status = 'needs_review';
          matchedItem.explanation = sanitizeShort(
            `人已给出行内改写方案“${replacement}”，待应用到 ${matchedItem.relativePath} 正文并复核其余文件。`,
            280,
          );
        }
      } else if (matchedItem.status === 'aligned') {
        matchedItem.explanation = sanitizeShort(
          `已按人的行内改写“${replacement}”落入模拟稿。`,
          280,
        );
      }
    } else if (rev.targetRelativePath) {
      // If the user already edited the file to contain the exact replacement text (so the old contradiction disappeared
      // and even if the replacement phrase wasn't in our preset vocabulary), reflect it cleanly!
      const normTarget = tryNormalizeHintRelativePath(rev.targetRelativePath);
      const parsedTarget = parsedFiles.find((f) => f.relativePath === normTarget);
      if (parsedTarget && rev.targetReplacementText) {
        const hitLine = parsedTarget.lines.find((l) => l.text.includes(rev.targetReplacementText!));
        if (hitLine) {
          pushItem(`inline_resolution_${rev.revisionId}`, {
            sourceKind: 'human_revision',
            sourceId: rev.revisionId,
            sourceSummary: rev.constraintText,
            relativePath: parsedTarget.relativePath,
            locationHint: hitLine.heading,
            lineNumber: hitLine.lineNumber,
            excerpt: sanitizeExcerpt(hitLine.text),
            status: 'aligned',
            evidenceBasis: 'exact_quote',
            explanation: `已按人的行内改写“${replacement}”对齐文件正文。`,
            humanResolutionText: replacement,
          });
        } else {
          pushItem(`inline_resolution_pending_${rev.revisionId}`, {
            sourceKind: 'human_revision',
            sourceId: rev.revisionId,
            sourceSummary: rev.constraintText,
            relativePath: parsedTarget.relativePath,
            locationHint: 'inline_revision',
            status: 'needs_review',
            evidenceBasis: 'deterministic_rule',
            explanation: `人指定将 ${parsedTarget.relativePath} 改写为“${replacement}”，但当前模拟稿尚未包含该改写文本。`,
            humanResolutionText: replacement,
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 7: Append Optional Model Audit Hints (STRICTLY `model_suggestion`)
  // -------------------------------------------------------------------------
  const modelHints = opts.modelAuditHints ?? [];
  modelHints.forEach((hint, idx) => {
    const safeStatus: DecisionImpactStatus = VALID_IMPACT_STATUSES.has(hint.status)
      ? hint.status
      : 'needs_review';
    const safeSourceKind: DecisionImpactItem['sourceKind'] =
      hint.sourceKind && VALID_SOURCE_KINDS.has(hint.sourceKind)
        ? hint.sourceKind
        : 'cross_file_audit';
    const safeRelPath = tryNormalizeHintRelativePath(hint.relativePath);
    const impactId = computeImpactId([
      'model_hint',
      idx,
      safeRelPath,
      hint.locationHint ?? '',
      hint.lineNumber ?? '',
      hint.sourceSummary,
    ]);

    items.push({
      impactId,
      sourceKind: safeSourceKind,
      ...(hint.sourceId ? { sourceId: sanitizeShort(hint.sourceId, 80) } : {}),
      sourceSummary: sanitizeShort(hint.sourceSummary, 180),
      relativePath: safeRelPath,
      ...(hint.locationHint ? { locationHint: sanitizeShort(hint.locationHint, 100) } : {}),
      ...(typeof hint.lineNumber === 'number' && Number.isInteger(hint.lineNumber) && hint.lineNumber >= 1
        ? { lineNumber: hint.lineNumber }
        : {}),
      ...(hint.excerpt ? { excerpt: sanitizeExcerpt(hint.excerpt) } : {}),
      status: safeStatus,
      // STRICT INVARIANT: Model hints NEVER impersonate deterministic_rule or exact_quote!
      evidenceBasis: 'model_suggestion',
      explanation: sanitizeShort(hint.explanation, 280),
    });
  });

  // -------------------------------------------------------------------------
  // Step 8: Summary Counts & Honest Coverage Note
  // -------------------------------------------------------------------------
  const summary: DecisionImpactMap['summary'] = {
    aligned: 0,
    needsReview: 0,
    contradiction: 0,
    preservedUnaffected: 0,
    unknown: 0,
  };
  for (const item of items) {
    switch (item.status) {
      case 'aligned':
        summary.aligned += 1;
        break;
      case 'needs_review':
        summary.needsReview += 1;
        break;
      case 'contradiction':
        summary.contradiction += 1;
        break;
      case 'preserved_unaffected':
        summary.preservedUnaffected += 1;
        break;
      case 'unknown':
        summary.unknown += 1;
        break;
    }
  }

  const semanticAuditApplied = Boolean(opts.semanticAuditExecuted || modelHints.length > 0);
  const coverageParts: string[] = [
    `已对模拟合并后完整工作区中的 ${parsedFiles.length} 个文本文件执行确定性规则检查。`,
  ];
  if (semanticAuditApplied) {
    coverageParts.push(
      `已合并 ${modelHints.length} 条语义模型审计建议（所有模型建议均标注为 model_suggestion，不替代人工确认）。`,
    );
  } else {
    coverageParts.push(
      '未执行语义模型审计（无 API Key 或未启用模型审查），仅保证确定性规则与原文引用覆盖，隐含语义差异需人工复核。',
    );
  }
  if (excludedFiles.length > 0) {
    const preview = excludedFiles
      .slice(0, 8)
      .map((f) => `${sanitizeShort(f.relativePath, 80)} (${f.reason})`)
      .join('、');
    const suffix = excludedFiles.length > 8 ? ` 等共 ${excludedFiles.length} 项` : '';
    coverageParts.push(`未审计跳过项（${excludedFiles.length}）：${preview}${suffix}。`);
  }
  if (summary.unknown > 0) {
    coverageParts.push(`另有 ${summary.unknown} 项因材料不足标为 unknown，未作猜测。`);
  }

  return {
    mergeId: sanitizeShort(opts.mergeId, 80),
    planRevision: opts.planRevision,
    computedAt,
    activeConstraints,
    items,
    summary,
    semanticAuditApplied,
    coverageNote: sanitizeShort(coverageParts.join(' '), 600),
  };
}

// ---------------------------------------------------------------------------
// 3. Mid-Flight Human Revision Helpers (Codex §4)
// ---------------------------------------------------------------------------

export function applyInlineHumanRevision(
  revisions: readonly HumanConstraintRevision[],
  newRevision: ApplyInlineHumanRevisionInput,
): HumanConstraintRevision[] {
  const mergeId = newRevision.mergeId?.trim();
  const constraintText = sanitizeShort(newRevision.constraintText ?? '', 300);
  if (!mergeId) {
    throw new DecisionImpactError('INVALID_REVISION', 'Revision mergeId is required.');
  }
  if (!constraintText) {
    throw new DecisionImpactError('INVALID_REVISION', 'Revision constraintText must be non-empty.');
  }

  const targetRelativePath = newRevision.targetRelativePath
    ? normalizeSafeRelativePath(newRevision.targetRelativePath)
    : undefined;
  const targetReplacementText = newRevision.targetReplacementText
    ? sanitizeShort(newRevision.targetReplacementText, 240)
    : undefined;
  const targetImpactId = newRevision.targetImpactId
    ? sanitizeShort(newRevision.targetImpactId, 80)
    : undefined;

  const entry: HumanConstraintRevision = {
    revisionId: newRevision.revisionId?.trim() || `rev_${crypto.randomBytes(6).toString('hex')}`,
    mergeId: sanitizeShort(mergeId, 80),
    constraintText,
    ...(targetImpactId ? { targetImpactId } : {}),
    ...(targetRelativePath ? { targetRelativePath } : {}),
    ...(targetReplacementText ? { targetReplacementText } : {}),
    createdAt:
      typeof newRevision.createdAt === 'number' && Number.isFinite(newRevision.createdAt)
        ? newRevision.createdAt
        : Date.now(),
  };

  const next = revisions
    .filter((existing) => {
      if (existing.revisionId === entry.revisionId) return false;
      if (entry.targetImpactId && existing.targetImpactId === entry.targetImpactId) return false;
      return true;
    })
    .map((existing) => ({ ...existing }));

  next.push(entry);
  next.sort((a, b) => a.createdAt - b.createdAt);
  return next;
}

export function buildRevisionDeltaBrief(
  revisions: readonly HumanConstraintRevision[],
  impactMap: DecisionImpactMap,
): RevisionDeltaBrief {
  const updatedConstraints = revisions
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((r) => ({
      revisionId: r.revisionId,
      constraintText: sanitizeShort(r.constraintText, 240),
      ...(r.targetImpactId ? { targetImpactId: r.targetImpactId } : {}),
      ...(r.targetRelativePath ? { targetRelativePath: tryNormalizeHintRelativePath(r.targetRelativePath) } : {}),
      ...(r.targetReplacementText
        ? { targetReplacementText: sanitizeShort(r.targetReplacementText, 180) }
        : {}),
    }));

  const humanResolvedItems = impactMap.items.filter((item) => Boolean(item.humanResolutionText));
  const remainingImpactedItems = impactMap.items.filter(
    (item) => item.status === 'contradiction' || item.status === 'needs_review',
  );
  const unknownItems = impactMap.items.filter((item) => item.status === 'unknown');
  const preservedItems = impactMap.items.filter((item) => item.status === 'preserved_unaffected');

  const md: string[] = [
    `# 约束变更增量对齐简报 (${sanitizeShort(impactMap.mergeId, 80)} · rev ${impactMap.planRevision})`,
    '',
    '## 1. 人类最新约束与行内修改',
  ];

  if (updatedConstraints.length === 0) {
    md.push('- （暂无新增人工约束修订）');
  } else {
    for (const c of updatedConstraints) {
      const targetInfo = c.targetRelativePath
        ? `（目标文件：\`${c.targetRelativePath}\`${c.targetReplacementText ? `，行内改写为：“${c.targetReplacementText}”` : ''}）`
        : c.targetReplacementText
          ? `（行内改写为：“${c.targetReplacementText}”）`
          : '';
      md.push(`- [${c.revisionId}] ${c.constraintText}${targetInfo}`);
    }
  }

  md.push('', '## 2. 已由人行内确认/改写的条目');
  if (humanResolvedItems.length === 0) {
    md.push('- （无）');
  } else {
    for (const item of humanResolvedItems) {
      const loc = item.lineNumber ? `${item.relativePath}:${item.lineNumber}` : item.relativePath;
      const stateLabel = item.status === 'aligned' ? '已落入模拟稿' : '待按人工方案写入正文';
      md.push(`- \`${loc}\` → 人工方案：“${item.humanResolutionText}”（${stateLabel}）`);
    }
  }

  md.push('', '## 3. 待继续对齐的受影响文件与句子');
  if (remainingImpactedItems.length === 0) {
    md.push('- 暂无未解决的矛盾或待复核条目。');
  } else {
    for (const item of remainingImpactedItems) {
      const loc = item.lineNumber ? `${item.relativePath}:${item.lineNumber}` : item.relativePath;
      const heading = item.locationHint ? ` (${item.locationHint})` : '';
      const quote = item.excerpt ? ` | 原文：“${item.excerpt}”` : '';
      md.push(
        `- [${item.status} · ${item.evidenceBasis}] \`${loc}\`${heading}${quote} — ${item.explanation}`,
      );
    }
  }

  md.push('', '## 4. 必须原样保留的未受影响条目');
  if (preservedItems.length === 0) {
    md.push('- （未标记单独保留条目）');
  } else {
    for (const item of preservedItems) {
      const loc = item.lineNumber ? `${item.relativePath}:${item.lineNumber}` : item.relativePath;
      const quote = item.excerpt ? ` — “${item.excerpt}”` : '';
      md.push(`- \`${loc}\`${quote}（严禁因本次约束调整误改）`);
    }
  }

  if (unknownItems.length > 0) {
    md.push('', '## 5. 材料不足（严禁猜测）');
    for (const item of unknownItems) {
      md.push(`- [unknown · ${item.evidenceBasis}] \`${item.relativePath}\` — ${item.explanation}`);
    }
  }

  md.push('', `> 覆盖说明：${impactMap.coverageNote}`);

  return {
    mergeId: impactMap.mergeId,
    planRevision: impactMap.planRevision,
    generatedAt: impactMap.computedAt,
    updatedConstraints,
    humanResolvedItems,
    remainingImpactedItems,
    unknownItems,
    preservedItems,
    markdown: md.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// 4. Class Facade (`DecisionImpactAnalyzer`)
// ---------------------------------------------------------------------------

export class DecisionImpactAnalyzer {
  private readonly nowFn: () => number;
  private readonly defaultMaxFileBytes: number;
  private readonly defaultMaxTotalBytes: number;

  constructor(opts: DecisionImpactAnalyzerOptions = {}) {
    this.nowFn = opts.now ?? (() => Date.now());
    this.defaultMaxFileBytes = opts.defaultMaxFileBytes ?? DEFAULT_MAX_WORKSPACE_FILE_BYTES;
    this.defaultMaxTotalBytes = opts.defaultMaxTotalBytes ?? DEFAULT_MAX_WORKSPACE_TOTAL_BYTES;
  }

  buildSimulatedMergedWorkspace(
    opts: BuildSimulatedMergedWorkspaceOptions,
  ): SimulatedMergedWorkspace {
    return buildSimulatedMergedWorkspace({
      ...opts,
      maxFileBytes: opts.maxFileBytes ?? this.defaultMaxFileBytes,
      maxTotalBytes: opts.maxTotalBytes ?? this.defaultMaxTotalBytes,
    });
  }

  analyze(opts: AnalyzeDecisionImpactOptions): DecisionImpactMap {
    return analyzeDecisionImpact({
      ...opts,
      now: opts.now ?? this.nowFn,
    });
  }

  applyInlineRevision(
    revisions: readonly HumanConstraintRevision[],
    newRevision: ApplyInlineHumanRevisionInput,
  ): HumanConstraintRevision[] {
    return applyInlineHumanRevision(revisions, {
      ...newRevision,
      createdAt: newRevision.createdAt ?? this.nowFn(),
    });
  }

  buildRevisionDeltaBrief(
    revisions: readonly HumanConstraintRevision[],
    impactMap: DecisionImpactMap,
  ): RevisionDeltaBrief {
    return buildRevisionDeltaBrief(revisions, impactMap);
  }
}
