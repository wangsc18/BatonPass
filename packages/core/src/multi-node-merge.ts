/**
 * Stage 7 · Three-Layer Natural-Language Multi-Node Merge Orchestrator (`MultiNodeMergeOrchestrator`).
 *
 * Supports merging `N >= 2` Process Tree nodes guided by verbatim human natural-language
 * directives across three deterministic + isolated semantic layers:
 *
 * - **Layer 1 · File-Level Selective Assembly (`file_assembly`)**:
 *   Disjoint file edits, single-node edits, unanimous multi-node edits, or explicit whole-file
 *   human directives (`prefer` / `exclude`) -> 100% deterministic assembly.
 * - **Layer 2 · Structured File Deterministic Merge (`structured_deterministic`)**:
 *   - `.xlsx`: multi-node `(visitId, companyId)` + canonical column merge via `structured-diff-helpers`
 *     & `spreadsheet-template` (supports V1/V2 templates, row swaps, natural-language field rules,
 *     conflict holding in `hold_conflict`, and non-mutating active human decision conflict alerts).
 *   - `.json`: top-level & nested dot-path key 3-way multi-node merge.
 *   - `.md` / `.txt`: ATX heading (`# / ## / ###`) section-level 3-way multi-node merge.
 * - **Layer 3 · Complex / Unstructured Semantic Merge Slot (`agent_semantic_slot`)**:
 *   When 2+ nodes modify the same complex file (`.pptx`, `.key`, `.docx`, binary media, code, or
 *   hazardous workbook), opens an isolated merge staging slot under an app-private persistent
 *   directory (`~/.batonpass/merge-staging/<mergeId>/`, NEVER `Library/Caches`) with OS-enforced
 *   read-only `inputs/{base, A, B, ...}/` and writable `output/`, registered in `DesiredMountTable`
 *   (`kind: 'merge_slot'`). Harness output NEVER overwrites live workspace directly; the Host
 *   independently verifies `output/` against the live target and `HumanDecisionStore`.
 * - **Atomic Human-Confirmed Commit (`commitMultiNodeMerge`)**:
 *   Requires explicit `humanConfirmed: true`, pre-publish live digest & grant recheck, persists
 *   intent via `DurableOperationLog` (`kind: 'candidate_publish'`) BEFORE writing, performs full
 *   read-back SHA-256 + workbook verification, releases & retires the merge slot, and seals a true
 *   multi-parent DAG merge node (`mergeParentNodeIds: [nodeA, nodeB, ...]`) in `ProcessTreeStore`
 *   while keeping every original branch 100% intact.
 *
 * Strictly zero external npm dependencies and strictly zero host-path leakage in public views.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentMergeStagingSlotPublicView,
  AgentSessionIdentity,
  DesiredMountEntry,
  DesiredMountPublicEntry,
  DesiredMountTableSnapshot,
  FieldMergeDecisionConflict,
  FieldMergeItemPlan,
  FolderSnapshotMeta,
  HumanDecisionRecord,
  HumanDecisionStatus,
  MergeBaseResolutionMode,
  MultiNodeFileAction,
  MultiNodeFilePlanItem,
  MultiNodeMergeLayer,
  MultiNodeMergeMode,
  MultiNodeMergePlan,
  MultiNodeMergeStatus,
  MultiNodeSelectedRef,
  OperationIntentRecord,
  OperationReconcileReport,
  OperationSelectedObjectRef,
  OperationViewBackfillTarget,
  ParsedMergeInstructionRule,
  ProcessTreeBranch,
  ProcessTreeNode,
  ProcessTreeThreePositions,
  SharedFolderGrant,
  SpreadsheetParseResult,
  SpreadsheetRow,
  StructuredSectionMergeItem,
  TemplateColumnMapping,
  VerifiedMergeSlotFileDiff,
  VmTimelineCheckpoint,
} from '@batonpass/protocol';
import type { ApfsFolderTimeMachine } from './apfs-clone.js';
import { isProtectedGitSegment, writeAllFdSync } from './fast-fs-client.js';
import type {
  FieldMergeActiveDecision,
  FieldMergeSpreadsheetAdapter,
} from './field-merge.js';
import { DEFAULT_FIELD_MERGE_SPREADSHEET_ADAPTER } from './field-merge.js';
import {
  assertPersistentNonCachePath,
  type GrantValidityCheckResult,
  type HostOperationLogPort,
} from './host-copy-session.js';
import type { RecordHumanDecisionInput } from './human-decisions.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';
import {
  buildGuestMountPath,
  MERGE_SLOT_MOUNT_PREFIX,
  type RegisterSlotMountInput,
} from './mount-table.js';
import {
  computeCanonicalDigest,
  type DurableOperationLog,
  type OperationStartupVerifier,
  type OperationVerificationCheck,
} from './operation-log.js';
import type {
  LowestCommonAncestorDetailedResult,
  RecordHostActionNodeParams,
  RecordMergeNodeParams,
} from './process-tree.js';
import {
  DEFAULT_VISIT_TEMPLATE_V2,
  parseTemplateWorkbook,
  readZipBuffer,
} from './spreadsheet-template.js';
import {
  applyJsonKeyMultiMerge,
  applyMarkdownSectionMultiMerge,
  applyXlsxMultiNodeCellMerge,
  extractXlsxMultiNodeCellDiffs,
  makeXlsxCellKey,
  planJsonKeyMultiMerge,
  planMarkdownSectionMultiMerge,
  type JsonKeyMultiMergePlanOk,
  type JsonResolutionChoice,
  type MarkdownResolutionChoice,
  type MarkdownSectionMultiMergePlan,
  type XlsxCellResolutionChoice,
  type XlsxMultiNodeDiffOk,
} from './structured-diff-helpers.js';
import {
  sanitizeAgentSessionIdentity,
  sanitizeTrajectoryText,
} from './trajectory-store.js';

/**
 * Persistent `0o700` host directory for multi-node merge staging and Layer 3 Agent merge slots.
 * Placed under `~/Library/Application Support/BatonPassSlots/merge-staging` (NOT `Library/Caches`
 * and strictly outside `~/.batonpass` and `~/Library/Application Support/BatonPass` so Swift
 * `HostFolderPolicy` permits mounting isolated Layer 3 merge slots without touching sensitive state).
 */
export const DEFAULT_MERGE_STAGING_DIR = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'BatonPassSlots',
  'merge-staging',
);
export const MAX_MERGE_REGISTRY_BYTES = 8 * 1024 * 1024; // 8 MiB

const SAFE_MERGE_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;

const ACTIVE_CONFIRMED_DECISION_STATUSES = new Set<HumanDecisionStatus>([
  'confirmed',
  'received',
  'applied',
  'verified',
]);

const STRUCTURED_XLSX_EXTS = new Set(['.xlsx']);
const STRUCTURED_JSON_EXTS = new Set(['.json']);
const STRUCTURED_MARKDOWN_EXTS = new Set(['.md', '.markdown', '.txt']);
const OOXML_TEXT_AUDIT_EXTS = new Set(['.pptx', '.docx']);
const PLAIN_TEXT_AUDIT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.css',
  '.js',
  '.ts',
  '.py',
]);

const CHINESE_ALIAS_STEMS: readonly string[] = [
  '甲',
  '乙',
  '丙',
  '丁',
  '戊',
  '己',
  '庚',
  '辛',
  '壬',
  '癸',
];
const CHINESE_ALIAS_NUMERALS: readonly string[] = [
  '一',
  '二',
  '三',
  '四',
  '五',
  '六',
  '七',
  '八',
  '九',
  '十',
];

/**
 * Bidirectional domain synonym groups connecting Chinese and English field/section names
 * across `.xlsx` columns (V1/V2), `.json` keys, and `.md` headings.
 */
interface FieldSynonymGroup {
  canonical: string;
  terms: readonly string[];
}

const FIELD_SYNONYM_GROUPS: readonly FieldSynonymGroup[] = [
  {
    canonical: 'arrivalTime',
    terms: ['到达时间', '预计到达时间', '抵达时间', '到访时间', 'arrivalTime', 'arrival_time', 'arrival time', 'arrival'],
  },
  {
    canonical: 'walkingSegment',
    terms: ['步行路线段', '步行路线', '步行段', '步行', 'walkingSegment', 'walking_segment', 'walking segment', 'walking'],
  },
  {
    canonical: 'notes',
    terms: ['现场备注', '说明备注', '备注', '批注', 'notes', 'note', 'remarks', 'remark'],
  },
  {
    canonical: 'quoteAmount',
    terms: ['报价金额', '报价', '价格', '金额', '单价', '费用', 'quoteAmount', 'quote_amount', 'price', 'pricing', 'amount', 'cost'],
  },
  {
    canonical: 'quoteQuarter',
    terms: ['报价季度', '季度', 'quoteQuarter', 'quote_quarter', 'quarter'],
  },
  {
    canonical: 'companyName',
    terms: ['公司名称', '公司名', '客户名称', '客户名', 'companyName', 'company_name'],
  },
  {
    canonical: 'address',
    terms: ['拜访地址', '地址', '地点', 'address', 'location'],
  },
  {
    canonical: 'theme',
    terms: ['theme', '主题', '配色', '视觉主题'],
  },
  {
    canonical: '引言',
    terms: ['引言', '简介', '概述', '开篇', '背景', 'introduction', 'intro', 'overview'],
  },
  {
    canonical: '总结',
    terms: ['总结', '结论', '摘要', '结语', 'summary', 'conclusion'],
  },
  {
    canonical: '路线安排',
    terms: ['路线安排', '行程安排', '拜访路线', '日程', 'itinerary', 'schedule', 'route'],
  },
  {
    canonical: '风险提示',
    terms: ['风险提示', '风险', '注意事项', 'risks', 'risk', 'caveats'],
  },
  {
    canonical: '预算',
    terms: ['预算汇总', '预算明细', '预算', 'budget'],
  },
];

interface FileCategoryRule {
  keyword: string;
  patterns: readonly string[];
  matchPath: (lowerRelPath: string, lowerBase: string, ext: string) => boolean;
}

const FILE_CATEGORY_RULES: readonly FileCategoryRule[] = [
  {
    keyword: '封面',
    patterns: ['封面', 'cover'],
    matchPath: (rel, base, ext) =>
      rel.includes('cover') ||
      rel.includes('封面') ||
      base.includes('cover') ||
      base.includes('封面') ||
      ((ext === '.pptx' || ext === '.ppt' || ext === '.key') &&
        (rel.includes('slide') || rel.includes('deck') || rel.includes('title'))),
  },
  {
    keyword: 'ppt',
    patterns: ['pptx', 'ppt', '幻灯片', '演示文稿', '演示', 'slides', 'slide', 'deck', 'keynote'],
    matchPath: (_rel, _base, ext) => ext === '.pptx' || ext === '.ppt' || ext === '.key',
  },
  {
    keyword: 'xlsx',
    patterns: ['xlsx', 'excel', '工作簿', '路线表', '行程表', '表格', 'spreadsheet', 'sheet'],
    matchPath: (_rel, _base, ext) => ext === '.xlsx' || ext === '.xls' || ext === '.csv',
  },
  {
    keyword: 'json',
    patterns: ['json', '配置文件', '配置', 'config', 'settings'],
    matchPath: (rel, _base, ext) => ext === '.json' || rel.includes('config'),
  },
  {
    keyword: 'md',
    patterns: ['markdown', 'readme', '说明文档', '文档'],
    matchPath: (_rel, _base, ext) => ext === '.md' || ext === '.markdown',
  },
  {
    keyword: 'docx',
    patterns: ['docx', 'word', '报告', '方案书', 'proposal', 'report'],
    matchPath: (rel, _base, ext) =>
      ext === '.docx' || ext === '.doc' || rel.includes('report') || rel.includes('proposal'),
  },
  {
    keyword: 'image',
    patterns: ['图片', '配图', '插图', 'logo', 'diagram', 'image', 'png', 'jpg'],
    matchPath: (_rel, _base, ext) =>
      ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.svg',
  },
];

// ---------------------------------------------------------------------------
// Error & Dependency Injection Ports
// ---------------------------------------------------------------------------

export type MultiNodeMergeErrorCode =
  | 'UNSAFE_STORAGE_PATH'
  | 'INVALID_INPUT'
  | 'PLAN_NOT_FOUND'
  | 'INVALID_STATE'
  | 'NODE_NOT_FOUND'
  | 'SNAPSHOT_UNAVAILABLE'
  | 'SLOT_NOT_OPEN'
  | 'SECURITY_VIOLATION'
  | 'READBACK_VERIFICATION_FAILED'
  | 'INVALID_STORE';

export class MultiNodeMergeError extends Error {
  readonly code: MultiNodeMergeErrorCode;

  constructor(code: MultiNodeMergeErrorCode, message: string) {
    super(message);
    this.name = 'MultiNodeMergeError';
    this.code = code;
  }
}

/** Structural port compatible with `ProcessTreeStore` (`process-tree.ts`). */
export interface MultiNodeProcessTreePort {
  getNode(nodeId: string, opts?: { includeThumbnail?: boolean }): ProcessTreeNode | null;
  getBranch(branchId: string): ProcessTreeBranch | null;
  getPositions(): ProcessTreeThreePositions;
  listNodes?(): ProcessTreeNode[];
  findLowestCommonAncestor?(
    nodeIds: readonly string[],
    opts?: { sealedOnly?: boolean },
  ): ProcessTreeNode | null;
  findLowestCommonAncestorDetailed?(
    nodeIds: readonly string[],
    opts?: { sealedOnly?: boolean },
  ): LowestCommonAncestorDetailedResult;
  recordMergeNode?(params: RecordMergeNodeParams): ProcessTreeNode;
  recordHostActionNode?(params: RecordHostActionNodeParams): ProcessTreeNode;
  recordSealedCheckpoint?(
    checkpoint: VmTimelineCheckpoint,
    opts?: {
      kind?: 'sealed' | 'partial';
      branchId?: string;
      note?: string;
      agent?: AgentSessionIdentity;
    },
  ): ProcessTreeNode;
  getProtectedSnapshotIdsByGrant?(opts?: { recentLimit?: number }): Map<string, string[]>;
}

/** Structural port compatible with `DesiredMountTable` (`mount-table.ts`). */
export interface MultiNodeMountTablePort {
  registerMergeSlot(input: RegisterSlotMountInput): {
    entry: DesiredMountEntry;
    publicView: DesiredMountPublicEntry;
    snapshot: DesiredMountTableSnapshot;
  };
  unregisterSlot(slotIdOrMountName: string): {
    removed: DesiredMountEntry | null;
    snapshot: DesiredMountTableSnapshot;
  };
  snapshot(): DesiredMountTableSnapshot;
  getEntryBySlotId?(slotId: string): DesiredMountEntry | null;
}

/** Structural port compatible with `ApfsFolderTimeMachine` (`apfs-clone.ts`). */
export interface MultiNodeTimeMachinePort {
  listSnapshots(grantId: string): FolderSnapshotMeta[];
  materializeSnapshotToDraftDir(
    grantId: string,
    snapshotId: string,
    targetDir: string,
  ): Promise<{ fileCount: number; method: 'apfs_clonefile' | 'copy_fallback' }>;
  createSnapshot(
    grant: SharedFolderGrant,
    label?: string,
    opts?: { protectedSnapshotIds?: readonly string[] },
  ): Promise<FolderSnapshotMeta>;
}

/** Structural port compatible with `HumanDecisionStore` (`human-decisions.ts`). */
export interface MultiNodeHumanDecisionPort {
  getDecision?(decisionId: string): HumanDecisionRecord | null;
  getActiveForBranch(
    branchId: string,
    opts?: {
      taskId?: string;
      verifiedOnly?: boolean;
      includePermanent?: boolean;
      now?: number;
      limit?: number;
    },
  ): HumanDecisionRecord[];
  recordDecision?(input: RecordHumanDecisionInput): HumanDecisionRecord;
}

/** Structural port compatible with `structured-diff-helpers.ts`. */
export interface MultiNodeStructuredDiffPort {
  extractXlsxMultiNodeCellDiffs: typeof extractXlsxMultiNodeCellDiffs;
  applyXlsxMultiNodeCellMerge: typeof applyXlsxMultiNodeCellMerge;
  planJsonKeyMultiMerge: typeof planJsonKeyMultiMerge;
  applyJsonKeyMultiMerge: typeof applyJsonKeyMultiMerge;
  planMarkdownSectionMultiMerge: typeof planMarkdownSectionMultiMerge;
  applyMarkdownSectionMultiMerge: typeof applyMarkdownSectionMultiMerge;
}

export const DEFAULT_STRUCTURED_DIFF_PORT: MultiNodeStructuredDiffPort = {
  extractXlsxMultiNodeCellDiffs,
  applyXlsxMultiNodeCellMerge,
  planJsonKeyMultiMerge,
  applyJsonKeyMultiMerge,
  planMarkdownSectionMultiMerge,
  applyMarkdownSectionMultiMerge,
};

export interface MultiNodeMergeOrchestratorOptions {
  /** App-private persistent staging root (default `~/.batonpass/merge-staging`). NEVER `Library/Caches`. */
  stagingDir?: string;
  /** Registry JSON path (`0o600`). Defaults to `<stagingDir>/plans.json`. */
  storePath?: string;
  processTree?: MultiNodeProcessTreePort;
  timeMachine?: MultiNodeTimeMachinePort | ApfsFolderTimeMachine;
  mountTable?: MultiNodeMountTablePort;
  operationLog?: HostOperationLogPort;
  humanDecisions?: MultiNodeHumanDecisionPort;
  /** Resolve a `SharedFolderGrant` by `grantId`. */
  resolveGrant?: (grantId: string) => SharedFolderGrant | null | undefined;
  /** Optional fallback resolver for sealed exploration-slot checkpoints stored outside ApfsFolderTimeMachine. */
  resolveExtraSnapshotDir?: (
    grantId: string,
    snapshotId: string,
    node?: ProcessTreeNode,
  ) => string | null | undefined;
  /** Default grant validity checker (may be overridden per commit). */
  verifyGrantValid?: (
    grantId: string,
    expectedGrantGeneration?: number,
  ) => GrantValidityCheckResult;
  spreadsheetAdapter?: FieldMergeSpreadsheetAdapter;
  structuredDiffHelpers?: MultiNodeStructuredDiffPort;
  /** Override maximum registry file size in bytes (defaults to `MAX_MERGE_REGISTRY_BYTES` 8 MiB; mainly for tests). */
  maxRegistryBytes?: number;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Public Method Input / Output Contracts
// ---------------------------------------------------------------------------

export interface PlanMultiNodeMergeInput {
  mergeId?: string;
  taskId?: string;
  /** Target shared folder grant ID (inferred from selected node snapshots if omitted). */
  targetGrantId?: string;
  targetMountName?: string;
  /** Target host directory path (inferred from `resolveGrant(targetGrantId)` if omitted). */
  targetHostPath?: string;
  /** Target branch receiving the final merge node (defaults to `liveBranchId`). */
  targetBranchId?: string;
  /** Target head node ID (defaults to target branch head or `liveHeadNodeId`). */
  targetHeadNodeId?: string;
  /** Selected node IDs (`N >= 2`). */
  selectedNodeIds: readonly string[];
  /** Explicit base node ID override; omitted auto-computes DAG LCA (or falls back to first selected node). */
  baseNodeId?: string | null;
  /** Verbatim human natural-language merge instruction. */
  instruction: string;
  /**
   * Merge strategy mode:
   * - `'auto'` (default): 3-layer hybrid (Layer 1 file assembly / Layer 2 structured / Layer 3 complex).
   * - `'agent_semantic'`: explicit deep semantic fusion — routes all changed files to Layer 3 isolated
   *   merge slot so a Harness inside the VM can reconcile cross-file meaning & consistency.
   */
  mergeMode?: MultiNodeMergeMode;
  /** Optional `.xlsx` template column mapping (auto-detects V1/V2 if omitted). */
  spreadsheetMapping?: TemplateColumnMapping;
  /**
   * Optional explicit snapshot directories keyed by `nodeId` (and optional `'base'`) for isolated
   * headless testing or direct workspace directory comparisons.
   */
  snapshotDirOverrides?: Record<string, string>;
  /** Optional explicit selected node metadata when running without a full `ProcessTreeStore`. */
  selectedNodeMetadataOverrides?: Record<
    string,
    Partial<Omit<MultiNodeSelectedRef, 'alias' | 'nodeId'>>
  >;
  /** Optional active confirmed human decisions (merged with `HumanDecisionStore` when configured). */
  activeDecisions?: Array<FieldMergeActiveDecision | HumanDecisionRecord>;
}

export interface MultiNodeConflictResolutionInput {
  relativePath: string;
  /** For Layer 2 `.json` (`theme`, `ui.fontSize`), `.md` (`## 引言`), or `.xlsx` (`V17::company-a::notes` or `V17:company-a:notes`). */
  sectionKey?: string;
  visitId?: string;
  companyId?: string;
  field?: string;
  /** Selected nodeId OR short alias (`A`, `B`, `C`). */
  chosenNodeId?: string;
  /** Explicit custom string/JSON value override. */
  customValue?: string;
  /** Explicitly revert this file or section back to Base. */
  keepBase?: boolean;
  /** Explicitly delete this JSON key or Markdown section. */
  deleteItem?: boolean;
}

export interface SubmitAgentMergeOutputInput {
  agent?: AgentSessionIdentity;
  summary: string;
}

export interface AgentMergeSlotHostPaths {
  mergeId: string;
  slotId: string;
  slotRootDir: string;
  inputsDir: string;
  inputDirsByAlias: Record<string, string>;
  briefFilePath: string;
  outputDir: string;
}

export interface VerifyAgentMergeOutputOptions {
  /**
   * When `true`, explicitly permits confirming a Layer 3 merge even when `output/` currently has
   * zero effective file changes relative to the live target (default `false`, Stage 7.3 P1-1).
   */
  allowNoOp?: boolean;
}

export interface VerifyAgentMergeOutputResult {
  plan: MultiNodeMergePlan;
  slot: AgentMergeStagingSlotPublicView;
  diffAgainstTarget: {
    added: string[];
    modified: string[];
    deleted: string[];
    unchanged: string[];
  };
  expectedFileChecks: Array<{
    relativePath: string;
    existsInOutput: boolean;
    changedFromTarget: boolean;
    sha256?: string;
  }>;
  unexpectedModifiedFiles: string[];
  decisionConflicts: FieldMergeDecisionConflict[];
  verificationSummary: string;
  readyForHumanConfirm: boolean;
}

export type MultiNodeMergeCrashStage =
  | 'after_intent_saved'
  | 'after_publish_before_tree'
  | 'after_publish_before_decision'
  | 'after_tree_before_reconcile';

export interface CommitMultiNodeMergeOptions {
  /** MUST be explicitly `true`; refuses any unconfirmed or agent-only commit. */
  humanConfirmed: boolean;
  approvedAt?: number;
  approvalGrantGeneration?: number;
  expectedWorkspaceRevision?: number;
  /** Override/inject grant validity check (run both before intent and immediately before atomic publish). */
  verifyGrantValid?: (expectedGrantGeneration?: number) => GrantValidityCheckResult;
  /** Override/inject DurableOperationLog port. */
  operationLog?: HostOperationLogPort;
  /** Optional label for the resulting multi-parent DAG merge node. */
  label?: string;
  /** Optional human note/rationale recorded on the merge node & decision. */
  reason?: string;
  /** Optional Harness identity attributed when Layer 3 participated. */
  agent?: AgentSessionIdentity;
  /** Optional one-shot file selection whitelist applied right before commit. */
  selectedFiles?: readonly string[];
  /** Optional one-shot conflict resolutions applied right before commit. */
  conflictResolutions?: readonly MultiNodeConflictResolutionInput[];
  /** Single-use approval token minted by preview or `verifyAgentMergeOutput` (Stage 7.3 P0-1). */
  approvalToken?: string;
  /** Strictly require `approvalToken` even if omitted (default `false` for backward compatibility). */
  requireApprovalToken?: boolean;
  /** Explicitly acknowledge and bypass non-written workspace dependency drift check (default `false`, Stage 7.3 P1-1). */
  ignoreDependencyDrift?: boolean;
  /** Record a `human_verified` decision into `HumanDecisionStore` (default `true` when store configured). */
  recordHumanDecision?: boolean;
  /** Deterministic hook invoked right before final pre-publish recheck (for concurrent-edit / revocation tests). */
  beforePrePublishRecheck?: () => void;
  /** Deterministic crash-injection hook for Stage 7 crash-recovery tests. */
  crashHook?: (stage: MultiNodeMergeCrashStage) => void;
  /** When true, leaves log unsettled so caller or startup reconciliation can test view backfill. */
  deferViewBackfill?: boolean;
}

export interface CommitMultiNodeMergeResult {
  status:
    | 'committed'
    | 'no_op'
    | 'rejected_not_confirmed'
    | 'rejected_cancelled'
    | 'rejected_unresolved_conflict'
    | 'rejected_awaiting_agent_output'
    | 'rejected_approval_stale'
    | 'rejected_dependency_drifted'
    | 'rejected_grant_invalid'
    | 'rejected_target_locked'
    | 'rejected_stale_target'
    | 'rejected_security_violation';
  txId?: string;
  committedNodeId?: string;
  mergeParentNodeIds: string[];
  mergedTargetDigest?: string;
  appliedFiles: Array<{
    relativePath: string;
    layer: MultiNodeMergeLayer;
    action: 'write' | 'delete';
    sha256?: string;
  }>;
  readbackVerified: boolean;
  alreadyApplied?: boolean;
  decisionId?: string;
  decisionConflicts: FieldMergeDecisionConflict[];
  plan: MultiNodeMergePlan;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Internal Persisted State Shapes
// ---------------------------------------------------------------------------

interface FileDigestEntry {
  present: boolean;
  sha256?: string;
  size?: number;
}

interface InternalBundleEntry {
  relativePath: string;
  layer: MultiNodeMergeLayer;
  action: 'write' | 'delete';
  expectedSha256?: string;
  size?: number;
}

interface InternalBundleManifest {
  version: 1;
  mergeId: string;
  txId: string;
  targetGrantId: string;
  targetMountName: string;
  targetBranchId: string;
  targetHostPath: string;
  mergeParentNodeIds: string[];
  label: string;
  mergeSummary: string;
  decisionId: string;
  slotId?: string;
  entries: InternalBundleEntry[];
  baselineTargetDigests: Record<string, FileDigestEntry>;
}

interface FrozenCandidateFileEntry {
  relativePath: string;
  sha256: string;
  size: number;
}

interface FrozenCandidateBundle {
  approvalToken: string;
  /** Unmounted private host directory (`<stagingDir>/<mergeId>/verified-candidates/<approvalToken>`), `0o500`/`0o400`. */
  candidateDir: string;
  frozenCandidateDigest: string;
  files: Record<string, FrozenCandidateFileEntry>;
  verifiedAt: number;
  verifiedActiveDecisionIds: string[];
  verifiedDependencyDigests: Record<string, string>;
}

interface StoredMergeRecord {
  plan: MultiNodeMergePlan;
  targetHostPath: string;
  targetMountName: string;
  /** Host-internal frozen snapshot root dirs (`'base'`, and each `nodeId`). */
  frozenSnapshotDirs: Record<string, string>;
  /** Alias -> frozen snapshot dir (`'base'`, `'A'`, `'B'`, ...). */
  frozenDirsByAlias: Record<string, string>;
  /** Live target file digests captured at plan time (keyed by relativePath). */
  baselineTargetDigests: Record<string, FileDigestEntry>;
  /** Canonical digest over the full live target directory at plan time. */
  baselineTargetDirDigest: string;
  /** Historical active human decisions snapshot captured at plan/recompute time (NEVER used to resurrect retracted store decisions). */
  capturedDecisions: Array<FieldMergeActiveDecision | HumanDecisionRecord>;
  /** Explicit caller-supplied inline decisions from `input.activeDecisions` (kept separate from `HumanDecisionStore` live queries). */
  explicitInputDecisions?: Array<FieldMergeActiveDecision | HumanDecisionRecord>;
  /** Active verified human decision IDs observed during latest plan/recompute/verify (Stage 7.3 P0-2). */
  planActiveDecisionIds?: string[];
  /** Audited non-written workspace dependency digests at latest plan/verify time (Stage 7.3 P1-1). */
  verifiedDependencyDigests?: Record<string, string>;
  spreadsheetMapping?: TemplateColumnMapping;
  /** Explicit user conflict overrides persisted across interactive edits. */
  explicitXlsxChoices: Record<string, Record<string, XlsxCellResolutionChoice>>;
  explicitJsonChoices: Record<string, Record<string, JsonResolutionChoice>>;
  explicitMdChoices: Record<string, Record<string, MarkdownResolutionChoice>>;
  explicitFileChoices: Record<string, { chosenNodeId?: string; keepBase?: boolean }>;
  /** Staged file paths for Layer 2 merged candidates (`relativePath -> absPath`). */
  stagedCandidateFiles: Record<string, string>;
  /** Host-internal slot directories if Layer 3 slot was opened. */
  slotHostPaths?: AgentMergeSlotHostPaths;
  slotGrantGeneration?: number;
  /** Immutable unmounted Layer 3 frozen candidate bundle created on `verifyAgentMergeOutput` pass (Stage 7.3 P0-1). */
  frozenCandidateBundle?: FrozenCandidateBundle;
}

interface PersistedMergeRegistryFile {
  version: 1;
  records: StoredMergeRecord[];
}

// ---------------------------------------------------------------------------
// Low-Level Safe Filesystem & Digest Helpers
// ---------------------------------------------------------------------------

function aliasForIndex(index: number): string {
  if (index >= 0 && index < 26) {
    return String.fromCharCode(65 + index);
  }
  return `N${index + 1}`;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256RegularFileNoFollow(filePath: string): { sha256: string; size: number } {
  const resolved = path.resolve(filePath);
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new MultiNodeMergeError(
      'SECURITY_VIOLATION',
      `Refusing symlink or non-regular file: ${resolved}`,
    );
  }
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new MultiNodeMergeError('SECURITY_VIOLATION', `Non-regular file at ${resolved}`);
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
    return { sha256: hash.digest('hex'), size: st.size };
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeSafeRelativePath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replaceAll('\\', '/').trim();
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const segs = cleaned.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return null;
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || isProtectedGitSegment(seg)) return null;
  }
  return segs.join('/');
}

function assertNoSymlinkPathInsideRoot(rootDir: string, relPath: string): string {
  const normalized = normalizeSafeRelativePath(relPath);
  if (!normalized) {
    throw new MultiNodeMergeError(
      'SECURITY_VIOLATION',
      `Unsafe or protected relative path rejected: "${relPath}"`,
    );
  }
  const segs = normalized.split('/');
  let cur = path.resolve(rootDir);
  const rootStat = fs.lstatSync(cur);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new MultiNodeMergeError(
      'SECURITY_VIOLATION',
      `Root directory must be a real non-symlink directory: ${cur}`,
    );
  }
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, segs[i]!);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new MultiNodeMergeError(
          'SECURITY_VIOLATION',
          `Refusing symlink component along path "${normalized}"`,
        );
      }
      if (i < segs.length - 1 && !st.isDirectory()) {
        throw new MultiNodeMergeError(
          'SECURITY_VIOLATION',
          `Expected directory along path "${normalized}"`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      throw err;
    }
  }
  return path.join(path.resolve(rootDir), ...segs);
}

function ensureSafeParentDirsInsideRoot(rootDir: string, relPath: string, mode = 0o755): string {
  const normalized = normalizeSafeRelativePath(relPath);
  if (!normalized) {
    throw new MultiNodeMergeError('SECURITY_VIOLATION', `Invalid relative path "${relPath}"`);
  }
  const segs = normalized.split('/');
  let cur = path.resolve(rootDir);
  for (let i = 0; i < segs.length - 1; i += 1) {
    cur = path.join(cur, segs[i]!);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new MultiNodeMergeError(
          'SECURITY_VIOLATION',
          `Conflicting symlink or non-directory ancestor along "${normalized}"`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      fs.mkdirSync(cur, { mode });
    }
  }
  return path.join(cur, segs[segs.length - 1]!);
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM' && code !== 'ENOTSUP') {
      throw err;
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function writeFileAtomicSync(
  targetPath: string,
  payload: Buffer,
  opts: { mode: number; privateDirCheck: boolean },
): void {
  const resolved = path.resolve(targetPath);
  const parentDir = opts.privateDirCheck
    ? ensurePrivateUserDir(path.dirname(resolved))
    : path.dirname(resolved);

  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new MultiNodeMergeError(
        'SECURITY_VIOLATION',
        `Refusing atomic write to symlink or non-regular file: ${resolved}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  const tmpPath = path.join(
    parentDir,
    `.bp-mmerge.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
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
  fs.renameSync(tmpPath, resolved);
  fsyncDirectoryBestEffort(parentDir);
}

interface ScannedFileInfo {
  relativePath: string;
  absPath: string;
  sha256: string;
  size: number;
}

/**
 * Recursively scans a real non-symlink directory for regular files, strictly skipping `.git`
 * and optionally throwing fail-closed if symlinks or `.git` entries are encountered.
 */
function scanDirectoryFilesStrict(
  rootDir: string,
  opts?: { rejectSymlinks?: boolean; rejectGitSegments?: boolean },
): Map<string, ScannedFileInfo> {
  const resolvedRoot = path.resolve(rootDir);
  const rootSt = fs.lstatSync(resolvedRoot);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new MultiNodeMergeError(
      'SECURITY_VIOLATION',
      `Directory must be a real non-symlink directory: ${resolvedRoot}`,
    );
  }

  const result = new Map<string, ScannedFileInfo>();

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > 64) return;
    const names = fs.readdirSync(absDir).sort();
    for (const name of names) {
      if (name === '.DS_Store') continue;
      if (isProtectedGitSegment(name)) {
        if (opts?.rejectGitSegments) {
          throw new MultiNodeMergeError(
            'SECURITY_VIOLATION',
            `Refusing protected .git segment inside merge directory: ${relPrefix ? `${relPrefix}/${name}` : name}`,
          );
        }
        continue;
      }
      const absChild = path.join(absDir, name);
      const relChild = relPrefix ? `${relPrefix}/${name}` : name;
      const st = fs.lstatSync(absChild);
      if (st.isSymbolicLink()) {
        if (opts?.rejectSymlinks) {
          throw new MultiNodeMergeError(
            'SECURITY_VIOLATION',
            `Refusing symlink inside merge directory: ${relChild}`,
          );
        }
        continue;
      }
      if (st.isDirectory()) {
        walk(absChild, relChild, depth + 1);
      } else if (st.isFile()) {
        const hashed = sha256RegularFileNoFollow(absChild);
        result.set(relChild, {
          relativePath: relChild,
          absPath: absChild,
          sha256: hashed.sha256,
          size: hashed.size,
        });
      }
    }
  };

  walk(resolvedRoot, '', 0);
  return result;
}

function computeDirectoryManifestDigest(files: ReadonlyMap<string, ScannedFileInfo>): string {
  const pairs = Array.from(files.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([rel, info]) => [rel, info.sha256, info.size]);
  return computeCanonicalDigest(pairs);
}

function computeAffectedFilesLiveDigest(
  targetHostPath: string,
  relativePaths: readonly string[],
): { digest: string; entries: Record<string, FileDigestEntry> } {
  const sorted = [...new Set(relativePaths)].sort();
  const entries: Record<string, FileDigestEntry> = {};
  for (const rel of sorted) {
    const abs = assertNoSymlinkPathInsideRoot(targetHostPath, rel);
    try {
      const hashed = sha256RegularFileNoFollow(abs);
      entries[rel] = { present: true, sha256: hashed.sha256, size: hashed.size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        entries[rel] = { present: false };
      } else {
        throw err;
      }
    }
  }
  return {
    digest: computeCanonicalDigest(entries),
    entries,
  };
}

function copyDirectoryNonSymlinkSafe(
  srcDir: string,
  dstDir: string,
  opts: { dirMode: number; fileMode: number },
): number {
  const resolvedSrc = path.resolve(srcDir);
  const srcSt = fs.lstatSync(resolvedSrc);
  if (srcSt.isSymbolicLink() || !srcSt.isDirectory()) {
    throw new MultiNodeMergeError(
      'SECURITY_VIOLATION',
      `Source directory must be a non-symlink directory: ${resolvedSrc}`,
    );
  }
  fs.mkdirSync(dstDir, { recursive: true, mode: opts.dirMode });
  let count = 0;

  const walk = (curSrc: string, curDst: string, depth: number): void => {
    if (depth > 64) return;
    const names = fs.readdirSync(curSrc).sort();
    for (const name of names) {
      if (isProtectedGitSegment(name) || name === '.DS_Store') continue;
      const srcChild = path.join(curSrc, name);
      const dstChild = path.join(curDst, name);
      const st = fs.lstatSync(srcChild);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        fs.mkdirSync(dstChild, { recursive: true, mode: opts.dirMode });
        walk(srcChild, dstChild, depth + 1);
      } else if (st.isFile()) {
        const bytes = fs.readFileSync(srcChild);
        writeFileAtomicSync(dstChild, bytes, { mode: opts.fileMode, privateDirCheck: false });
        count += 1;
      }
    }
  };

  walk(resolvedSrc, dstDir, 0);
  return count;
}

/** Recursively enforces OS-level read-only permissions (files `0o400`, dirs `0o500`) bottom-up. */
function enforceReadOnlyTree(rootDir: string): void {
  if (typeof process.getuid !== 'function') return;
  const walk = (absDir: string, depth: number): void => {
    if (depth > 64) return;
    const names = fs.readdirSync(absDir);
    for (const name of names) {
      const child = path.join(absDir, name);
      const st = fs.lstatSync(child);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(child, depth + 1);
        fs.chmodSync(child, 0o500);
      } else if (st.isFile()) {
        fs.chmodSync(child, 0o400);
      }
    }
  };
  walk(rootDir, 0);
  fs.chmodSync(rootDir, 0o500);
}

/** Recursively restores owner write permissions top-down so read-only staging dirs can be cleaned cleanly. */
function makeTreeWritable(rootDir: string): void {
  if (typeof process.getuid !== 'function') return;
  const walk = (absDir: string, depth: number): void => {
    if (depth > 64) return;
    try {
      const st = fs.lstatSync(absDir);
      if (st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        fs.chmodSync(absDir, 0o700);
        const names = fs.readdirSync(absDir);
        for (const name of names) {
          walk(path.join(absDir, name), depth + 1);
        }
      } else if (st.isFile()) {
        fs.chmodSync(absDir, 0o600);
      }
    } catch {
      // best effort cleanup prep
    }
  };
  walk(rootDir, 0);
}

function removeStagingSubtreeSafe(dirPath: string): void {
  try {
    fs.lstatSync(dirPath);
  } catch {
    return;
  }
  makeTreeWritable(dirPath);
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function normalizeGrantValidity(result: GrantValidityCheckResult): {
  valid: boolean;
  reason?: string;
} {
  if (typeof result === 'boolean') {
    return { valid: result, reason: result ? undefined : 'Grant check returned false' };
  }
  return result;
}

// ---------------------------------------------------------------------------
// 1. Natural-Language Merge Directive Parser
// ---------------------------------------------------------------------------

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasAnyNodeReference(
  text: string,
  selectedNodes: readonly MultiNodeSelectedRef[],
): boolean {
  return matchNodeInClause(text, selectedNodes) !== null;
}

const EXCLUDE_CLAUSE_RE =
  /(?:不要|别用|别保留|不保留|不采用|不使用|不取|不用|不合并|不需要|忽略|舍弃|丢弃|去掉|剔除|排除|删除|跳过|放弃)|\b(?:don['’]?t|do\s+not|never)\s+(?:keep|take|use|include|merge|apply|retain)\b|\b(?:skip|drop|exclude|ignore|omit|discard|reject|remove|without)\b/i;

const PREFER_CLAUSE_RE =
  /(?:保留|采用|使用|加上|沿用|选用|选择|合入|合并|采纳|优先|以.+为准|(?<![不别没])取|(?<![不别没])用|(?<![不别没])要)|\b(?:keep|take|use|prefer|pick|choose|adopt|apply|include|retain|merge|from)\b/i;

const ACTION_START_RE =
  /^\s*(?:不要|别用|不保留|不采用|不使用|不取|忽略|舍弃|去掉|排除|保留|采用|使用|加上|沿用|取|用|keep|take|use|prefer|pick|skip|drop|exclude|ignore|omit|discard|remove)\b/i;

interface NodeMatchResult {
  node: MultiNodeSelectedRef;
  confidence: 'exact' | 'keyword';
  matchedSpan: string;
}

function indexForChineseStemOrNumeral(token: string): number {
  const stemIdx = CHINESE_ALIAS_STEMS.indexOf(token);
  if (stemIdx >= 0) return stemIdx;
  const numIdx = CHINESE_ALIAS_NUMERALS.indexOf(token);
  if (numIdx >= 0) return numIdx;
  if (/^[1-9]$/.test(token)) {
    return Number.parseInt(token, 10) - 1;
  }
  return -1;
}

function matchAllNodesInClause(
  clause: string,
  selectedNodes: readonly MultiNodeSelectedRef[],
): NodeMatchResult[] {
  if (!clause.trim() || selectedNodes.length === 0) return [];

  const found: Array<NodeMatchResult & { index: number }> = [];
  const seenNodeIds = new Set<string>();
  let masked = clause;

  const maskRange = (start: number, length: number): void => {
    masked = masked.slice(0, start) + ' '.repeat(length) + masked.slice(start + length);
  };

  const record = (node: MultiNodeSelectedRef, confidence: 'exact' | 'keyword', start: number, span: string): void => {
    if (seenNodeIds.has(node.nodeId)) return;
    seenNodeIds.add(node.nodeId);
    found.push({ node, confidence, matchedSpan: span, index: start });
    maskRange(start, span.length);
  };

  // 1. Exact nodeId or branchId match (longest first)
  const byIdLen = [...selectedNodes].sort((a, b) => b.nodeId.length - a.nodeId.length);
  for (const node of byIdLen) {
    if (seenNodeIds.has(node.nodeId)) continue;
    if (node.nodeId.length >= 3) {
      const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(node.nodeId)}(?![A-Za-z0-9_-])`, 'i');
      const m = re.exec(masked);
      if (m) {
        record(node, 'exact', m.index, m[0]);
        continue;
      }
    }
    if (node.branchId.length >= 3) {
      const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(node.branchId)}(?![A-Za-z0-9_-])`, 'i');
      const m = re.exec(masked);
      if (m) {
        record(node, 'exact', m.index, m[0]);
      }
    }
  }

  // 2. Exact branchLabel or nodeLabel substring match (longest label first, minimum length 2)
  const labelCandidates: Array<{ node: MultiNodeSelectedRef; label: string }> = [];
  for (const node of selectedNodes) {
    if (seenNodeIds.has(node.nodeId)) continue;
    const bLabel = node.branchLabel.trim();
    const nLabel = node.nodeLabel.trim();
    if (bLabel.length >= 2) labelCandidates.push({ node, label: bLabel });
    if (nLabel.length >= 2) labelCandidates.push({ node, label: nLabel });
  }
  labelCandidates.sort((a, b) => b.label.length - a.label.length);
  for (const cand of labelCandidates) {
    if (seenNodeIds.has(cand.node.nodeId)) continue;
    const idx = masked.toLowerCase().indexOf(cand.label.toLowerCase());
    if (idx >= 0) {
      record(cand.node, 'exact', idx, masked.slice(idx, idx + cand.label.length));
    }
  }

  // 3. Explicit prefixed Chinese/English node/branch/option references: 节点A / 分支B / 方案乙 / node A / branch B
  const cnPrefixedRe =
    /(?:节点|分支|方案|版本|候选|草稿|路线)\s*([A-Za-z]|[甲乙丙丁戊己庚辛壬癸]|[一二三四五六七八九十]|[1-9])(?![A-Za-z0-9_])/g;
  const cnHits: Array<{ node: MultiNodeSelectedRef; index: number; span: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = cnPrefixedRe.exec(masked)) !== null) {
    const rawTok = m[1]!;
    const upper = rawTok.toUpperCase();
    const byAlias = selectedNodes.find((n) => n.alias.toUpperCase() === upper);
    if (byAlias) {
      cnHits.push({ node: byAlias, index: m.index, span: m[0] });
      continue;
    }
    const idx = indexForChineseStemOrNumeral(rawTok);
    if (idx >= 0 && idx < selectedNodes.length) {
      cnHits.push({ node: selectedNodes[idx]!, index: m.index, span: m[0] });
    }
  }
  for (const hit of cnHits) {
    record(hit.node, 'exact', hit.index, hit.span);
  }

  const enPrefixedRe =
    /\b(?:node|branch|option|candidate|draft|version)\s*#?\s*([A-Za-z]|[1-9])\b/gi;
  const enHits: Array<{ node: MultiNodeSelectedRef; index: number; span: string }> = [];
  while ((m = enPrefixedRe.exec(masked)) !== null) {
    const rawTok = m[1]!;
    const upper = rawTok.toUpperCase();
    const byAlias = selectedNodes.find((n) => n.alias.toUpperCase() === upper);
    if (byAlias) {
      enHits.push({ node: byAlias, index: m.index, span: m[0] });
      continue;
    }
    const idx = indexForChineseStemOrNumeral(rawTok);
    if (idx >= 0 && idx < selectedNodes.length) {
      enHits.push({ node: selectedNodes[idx]!, index: m.index, span: m[0] });
    }
  }
  for (const hit of enHits) {
    record(hit.node, 'exact', hit.index, hit.span);
  }

  // 4. Standalone alias letters (`A`, `B`, `C`, ...) with strict boundaries so English words
  //    like "take a look" or "README.md" NEVER falsely trigger alias `A`.
  for (const node of selectedNodes) {
    if (seenNodeIds.has(node.nodeId)) continue;
    const alias = node.alias.trim();
    if (!alias) continue;
    const esc = escapeRegex(alias);

    const upperRe = new RegExp(`(?<![A-Za-z0-9_/.])${esc}(?![A-Za-z0-9_.-])`);
    const um = upperRe.exec(masked);
    if (um) {
      record(node, 'exact', um.index, um[0]);
      continue;
    }

    const lowerAlias = alias.toLowerCase();
    const lowerEsc = escapeRegex(lowerAlias);
    if (lowerAlias === 'a') {
      const safeLowerA = new RegExp(
        `(?<![A-Za-z0-9_/.])a(?=['’]s\\b|的)|\\b(?:from|of)\\s+a(?=$|[\\s,.;!?])`,
      );
      const lm = safeLowerA.exec(masked);
      if (lm) {
        record(node, 'exact', lm.index, lm[0]);
      }
    } else {
      const safeLowerOther = new RegExp(
        `(?<![A-Za-z0-9_/.])${lowerEsc}(?=['’]s\\b|的)|\\b(?:from|of|keep|take|use|prefer|skip|drop|exclude)\\s+${lowerEsc}(?![A-Za-z0-9_.-])`,
      );
      const lm = safeLowerOther.exec(masked);
      if (lm) {
        record(node, 'exact', lm.index, lm[0]);
      }
    }
  }

  // 5. Harness label match (only if nothing else matched and it uniquely identifies one node)
  if (found.length === 0) {
    const lowerMasked = masked.toLowerCase();
    const harnessMatches = selectedNodes.filter(
      (n) =>
        n.harnessLabel &&
        n.harnessLabel.trim().length >= 2 &&
        lowerMasked.includes(n.harnessLabel.trim().toLowerCase()),
    );
    if (harnessMatches.length === 1) {
      const node = harnessMatches[0]!;
      const idx = lowerMasked.indexOf(node.harnessLabel!.trim().toLowerCase());
      record(node, 'keyword', idx, node.harnessLabel!);
    }
  }

  found.sort((a, b) => a.index - b.index);
  return found.map(({ node, confidence, matchedSpan }) => ({ node, confidence, matchedSpan }));
}

function matchNodeInClause(
  clause: string,
  selectedNodes: readonly MultiNodeSelectedRef[],
): NodeMatchResult | null {
  return matchAllNodesInClause(clause, selectedNodes)[0] ?? null;
}

function splitSingleClauseBySoftConjunctions(
  segment: string,
  selectedNodes: readonly MultiNodeSelectedRef[],
): string[] {
  const results: string[] = [];
  let current = segment.trim();
  if (!current) return results;

  // First handle "X 而不是 Y" / "X instead of Y" / "X rather than Y"
  const contrastSplitRe = /\s*(?:而不是|而非|\binstead\s+of\b|\brather\s+than\b)\s*/i;
  const contrastMatch = contrastSplitRe.exec(current);
  if (contrastMatch && contrastMatch.index > 0) {
    const left = current.slice(0, contrastMatch.index).trim();
    const right = current.slice(contrastMatch.index + contrastMatch[0].length).trim();
    if (left && right && hasAnyNodeReference(right, selectedNodes)) {
      results.push(...splitSingleClauseBySoftConjunctions(left, selectedNodes));
      results.push(`exclude ${right}`);
      return results;
    }
  }

  // Conditionally split on `、` or `\band\b` ONLY when splitting separates distinct node clauses
  // or introduces a new action verb (preserving phrases like "保留 A 的封面、到达时间" or "Keep cover.pptx and arrivalTime from A").
  const softDelimRe = /(?:、|\s+\band\b\s+|\s+\bthen\b\s+)/i;
  let remaining = current;
  while (remaining) {
    const m = softDelimRe.exec(remaining);
    if (!m) {
      results.push(remaining.trim());
      break;
    }
    const left = remaining.slice(0, m.index).trim();
    const right = remaining.slice(m.index + m[0].length).trim();
    const isThen = /\bthen\b/i.test(m[0]);
    const shouldSplit =
      isThen ||
      (left.length > 0 &&
        right.length > 0 &&
        ((hasAnyNodeReference(left, selectedNodes) && hasAnyNodeReference(right, selectedNodes)) ||
          ACTION_START_RE.test(right)));

    if (shouldSplit) {
      if (left) results.push(left);
      remaining = right;
    } else {
      // Do not split at this occurrence; search past it by merging into current token
      // Scan for any later soft delimiter where splitting DOES apply
      let splitIdx = -1;
      let splitLen = 0;
      let searchOffset = m.index + m[0].length;
      while (searchOffset < remaining.length) {
        const sub = remaining.slice(searchOffset);
        const nextM = softDelimRe.exec(sub);
        if (!nextM) break;
        const absIdx = searchOffset + nextM.index;
        const candLeft = remaining.slice(0, absIdx).trim();
        const candRight = remaining.slice(absIdx + nextM[0].length).trim();
        const candThen = /\bthen\b/i.test(nextM[0]);
        if (
          candThen ||
          (candLeft.length > 0 &&
            candRight.length > 0 &&
            ((hasAnyNodeReference(candLeft, selectedNodes) &&
              hasAnyNodeReference(candRight, selectedNodes)) ||
              ACTION_START_RE.test(candRight)))
        ) {
          splitIdx = absIdx;
          splitLen = nextM[0].length;
          break;
        }
        searchOffset = absIdx + nextM[0].length;
      }
      if (splitIdx >= 0) {
        results.push(remaining.slice(0, splitIdx).trim());
        remaining = remaining.slice(splitIdx + splitLen).trim();
      } else {
        results.push(remaining.trim());
        break;
      }
    }
  }

  return results.filter((s) => s.length > 0);
}

function splitInstructionIntoClauses(
  instruction: string,
  selectedNodes: readonly MultiNodeSelectedRef[],
): string[] {
  const normalized = instruction.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  // Primary strong clause delimiters (Chinese/English punctuation + contrastive/sequential markers)
  // Keep "除了" attached to its following clause so polarity detection recognizes "除了 X".
  const preSegmented = normalized
    .replace(/(?:但是|不过|然而|此外|另外|同时|然后|接着)/g, '；')
    .replace(/\b(?:but|however|while|whereas)\b/gi, ';')
    .replace(/除了/g, '；除了');

  const roughParts = preSegmented
    .split(/[\n，,。；;!！?？]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const clauses: string[] = [];
  for (const part of roughParts) {
    const cleanedPart = part
      .replace(/^(?:and|then|but|also|plus)\s+/i, '')
      .replace(/^(?:并且|以及|还有|而且|并)\s*/, '')
      .trim();
    if (cleanedPart) {
      clauses.push(...splitSingleClauseBySoftConjunctions(cleanedPart, selectedNodes));
    }
  }
  return clauses;
}

const EXPLICIT_FILENAME_RE =
  /([A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff/.-]*\.(?:xlsx|xls|csv|json|md|markdown|txt|pptx|ppt|key|docx|doc|pdf|png|jpe?g|webp|svg|html|css|ts|tsx|js|jsx|py|swift|yaml|yml|xml))/gi;

function extractFileKeywordsFromClause(
  clause: string,
  availableRelativePaths: readonly string[],
): { fileKeywords: string[]; exactFileMatch: boolean } {
  const lowerClause = clause.toLowerCase();
  const matched = new Set<string>();
  let exactFileMatch = false;

  const normalizedPaths = availableRelativePaths
    .map((p) => p.replaceAll('\\', '/').trim())
    .filter((p) => p.length > 0);

  // 1. Exact relative path or basename match against `availableRelativePaths`
  for (const relPath of normalizedPaths) {
    const lowerRel = relPath.toLowerCase();
    const base = path.posix.basename(relPath);
    const lowerBase = base.toLowerCase();
    const ext = path.posix.extname(lowerBase);
    const stem = ext ? lowerBase.slice(0, -ext.length) : lowerBase;

    if (lowerClause.includes(lowerRel) || lowerClause.includes(lowerBase)) {
      matched.add(relPath);
      exactFileMatch = true;
      continue;
    }

    // Match filename stem when stem is distinctive (>= 2 chars and not a generic single-letter alias)
    if (stem.length >= 2) {
      const isAsciiOnly = /^[a-z0-9_-]+$/i.test(stem);
      if (isAsciiOnly) {
        const stemRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(stem)}(?![A-Za-z0-9_-])`, 'i');
        if (stemRe.test(clause)) {
          matched.add(relPath);
          exactFileMatch = true;
        }
      } else if (lowerClause.includes(stem)) {
        matched.add(relPath);
        exactFileMatch = true;
      }
    }
  }

  // 2. Explicit filename tokens written in the clause (even if not yet in availableRelativePaths)
  EXPLICIT_FILENAME_RE.lastIndex = 0;
  let fm: RegExpExecArray | null;
  while ((fm = EXPLICIT_FILENAME_RE.exec(clause)) !== null) {
    const token = fm[1]!;
    const lowerTok = token.toLowerCase();
    const resolved = normalizedPaths.filter(
      (p) => p.toLowerCase() === lowerTok || path.posix.basename(p).toLowerCase() === lowerTok,
    );
    if (resolved.length > 0) {
      for (const r of resolved) matched.add(r);
      exactFileMatch = true;
    } else {
      matched.add(token);
      exactFileMatch = true;
    }
  }

  // Mask explicit filenames matched in steps 1 & 2 before running broad category matching in step 3,
  // so e.g. `proposal.pptx` does NOT trigger the `.pptx` category wildcard onto `cover.pptx`!
  let categoryResidual = clause;
  for (const mPath of matched) {
    categoryResidual = categoryResidual.replace(new RegExp(escapeRegex(mPath), 'gi'), ' ');
    const base = path.posix.basename(mPath);
    if (base.length >= 2) {
      categoryResidual = categoryResidual.replace(new RegExp(escapeRegex(base), 'gi'), ' ');
    }
  }
  const lowerCategoryResidual = categoryResidual.toLowerCase();

  // 3. Semantic file category keywords (`封面`, `ppt`, `xlsx`, `config`, `readme`, `docx`, etc.)
  for (const cat of FILE_CATEGORY_RULES) {
    let hitPattern = false;
    for (const pat of cat.patterns) {
      const isAscii = /^[a-z0-9_-]+$/i.test(pat);
      if (isAscii) {
        const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(pat)}(?![A-Za-z0-9_])`, 'i');
        if (re.test(categoryResidual)) {
          hitPattern = true;
          break;
        }
      } else if (lowerCategoryResidual.includes(pat.toLowerCase())) {
        hitPattern = true;
        break;
      }
    }
    if (!hitPattern) continue;

    const pathHits = normalizedPaths.filter((p) => {
      const lowerRel = p.toLowerCase();
      const lowerBase = path.posix.basename(lowerRel);
      const ext = path.posix.extname(lowerBase);
      return cat.matchPath(lowerRel, lowerBase, ext);
    });
    if (pathHits.length > 0) {
      for (const p of pathHits) matched.add(p);
    } else if (matched.size === 0 || cat.keyword === '封面' || cat.keyword === 'ppt') {
      // Preserve raw category keyword when no file path matched so the parsed rule remains auditable
      matched.add(cat.keyword);
    }
  }

  return {
    fileKeywords: Array.from(matched),
    exactFileMatch,
  };
}

const ENGLISH_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'from',
  'with',
  'that',
  'this',
  'keep',
  'take',
  'use',
  'prefer',
  'pick',
  'choose',
  'adopt',
  'apply',
  'include',
  'retain',
  'merge',
  'skip',
  'drop',
  'exclude',
  'ignore',
  'omit',
  'discard',
  'reject',
  'remove',
  'without',
  'instead',
  'rather',
  'than',
  'then',
  'but',
  'however',
  'while',
  'node',
  'branch',
  'option',
  'candidate',
  'draft',
  'version',
  'file',
  'files',
  'section',
  'field',
  'column',
  'key',
  'copy',
  'only',
  'rest',
  'other',
  'others',
  'all',
  'dont',
  'not',
  'never',
  'of',
  'in',
  'on',
  'to',
  'by',
  'as',
  'is',
  'be',
  'cover',
  'ppt',
  'pptx',
  'xlsx',
  'json',
  'md',
  'txt',
  'docx',
  'pdf',
  'slides',
  'slide',
  'deck',
  'config',
  'readme',
]);

function extractFieldKeywordsFromClause(
  clause: string,
  fileKeywords: readonly string[],
  nodeMatches: readonly NodeMatchResult[],
): { fieldKeywords: string[]; exactFieldMatch: boolean } {
  const matched = new Set<string>();
  let exactFieldMatch = false;

  // Mask out matched filenames & node identifiers so they aren't re-extracted as field names
  let residual = clause;
  for (const fk of fileKeywords) {
    if (fk.length >= 2) {
      residual = residual.replace(new RegExp(escapeRegex(fk), 'gi'), ' ');
      const base = path.posix.basename(fk);
      if (base.length >= 2) {
        residual = residual.replace(new RegExp(escapeRegex(base), 'gi'), ' ');
      }
    }
  }
  for (const nm of nodeMatches) {
    if (nm.matchedSpan && nm.matchedSpan.length >= 2) {
      residual = residual.replace(new RegExp(escapeRegex(nm.matchedSpan), 'gi'), ' ');
    }
  }

  // 1. Backtick or bracket quoted identifiers (`apiTimeout`, 「部署步骤」, "retryCount")
  const quotedRe = /`([^`]{1,64})`|「([^」]{1,64})」|"([^"]{1,64})"/g;
  let qm: RegExpExecArray | null;
  while ((qm = quotedRe.exec(residual)) !== null) {
    const tok = (qm[1] ?? qm[2] ?? qm[3] ?? '').trim();
    if (tok && !fileKeywords.includes(tok)) {
      matched.add(tok);
      exactFieldMatch = true;
    }
  }

  // 2. Built-in bilingual field & section synonym matching
  const lowerResidual = residual.toLowerCase();
  for (const group of FIELD_SYNONYM_GROUPS) {
    // Sort longest terms first so `预计到达时间` / `步行路线段` matches before shorter substrings
    const sortedTerms = [...group.terms].sort((a, b) => b.length - a.length);
    for (const term of sortedTerms) {
      const isAscii = /^[a-z0-9_ -]+$/i.test(term);
      if (isAscii) {
        const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(term)}(?![A-Za-z0-9_])`, 'i');
        const hit = re.exec(residual);
        if (hit) {
          // Preserve canonical English identifier when user wrote English (e.g. `arrivalTime` / `theme`)
          matched.add(group.canonical);
          exactFieldMatch = true;
          break;
        }
      } else if (lowerResidual.includes(term.toLowerCase())) {
        // Preserve the recognizable Chinese term that the user wrote (e.g. `到达时间`, `步行段`, `备注`, `价格`, `引言`)
        // while `expandFieldKeywordAliases` maps it to canonical columns/headings during planning!
        matched.add(term);
        exactFieldMatch = true;
        break;
      }
    }
  }

  // 3. Explicit dot-path / camelCase / snake_case JSON/config identifiers (e.g. `ui.fontSize`, `maxRetries`, `retry_count`)
  const identRe = /\b([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_]+)+|[a-z]+(?:[A-Z][a-zA-Z0-9]*)+|[a-z]+_[a-z0-9_]+)\b/g;
  let im: RegExpExecArray | null;
  while ((im = identRe.exec(residual)) !== null) {
    const tok = im[1]!;
    const lowerTok = tok.toLowerCase();
    if (ENGLISH_STOPWORDS.has(lowerTok)) continue;
    if (
      nodeMatches.some(
        (nm) =>
          lowerTok === nm.node.nodeId.toLowerCase() || lowerTok === nm.node.branchId.toLowerCase(),
      )
    ) {
      continue;
    }
    if (!matched.has(tok)) {
      matched.add(tok);
      exactFieldMatch = true;
    }
  }

  // 4. Open Chinese section/field phrases explicitly marked with 章节/字段/列/部分 (e.g., "部署步骤章节", "预算明细字段")
  const explicitCnFieldRe = /([\u4e00-\u9fff]{2,12})(?:章节|小节|字段|列|配置项)/g;
  let cm: RegExpExecArray | null;
  while ((cm = explicitCnFieldRe.exec(residual)) !== null) {
    const phrase = cm[1]!.trim();
    if (phrase && !matched.has(phrase)) {
      matched.add(phrase);
    }
  }

  return {
    fieldKeywords: Array.from(matched),
    exactFieldMatch,
  };
}

/**
 * Parses a human natural-language merge instruction (Chinese, English, or mixed) into an
 * auditable list of `ParsedMergeInstructionRule` items for human preview and deterministic
 * Layer 1/2/3 planning. Never silently guesses unreferenced rules.
 */
export function parseNaturalLanguageMergeDirective(
  instruction: string,
  selectedNodes: readonly MultiNodeSelectedRef[],
  availableRelativePaths: readonly string[],
): ParsedMergeInstructionRule[] {
  const cleanInstruction = sanitizeTrajectoryText(instruction, 2000);
  if (!cleanInstruction) return [];

  const clauses = splitInstructionIntoClauses(cleanInstruction, selectedNodes);
  const rules: ParsedMergeInstructionRule[] = [];
  let lastActionIntent: 'prefer' | 'exclude' | null = null;

  for (const rawClause of clauses) {
    const trimmed = rawClause.trim();
    if (!trimmed) continue;

    const nodeMatches = matchAllNodesInClause(trimmed, selectedNodes);
    const { fileKeywords, exactFileMatch } = extractFileKeywordsFromClause(
      trimmed,
      availableRelativePaths,
    );
    const { fieldKeywords, exactFieldMatch } = extractFieldKeywordsFromClause(
      trimmed,
      fileKeywords,
      nodeMatches,
    );

    let intent: 'prefer' | 'exclude' | 'note';
    const hasExclude = EXCLUDE_CLAUSE_RE.test(trimmed);
    const hasPrefer = PREFER_CLAUSE_RE.test(trimmed);
    const startsWithExcept = /^除了/.test(trimmed);

    if (hasExclude || (startsWithExcept && !hasPrefer)) {
      intent = 'exclude';
      lastActionIntent = 'exclude';
    } else if (hasPrefer) {
      intent = 'prefer';
      lastActionIntent = 'prefer';
    } else if (nodeMatches.length > 0 && (fileKeywords.length > 0 || fieldKeywords.length > 0)) {
      intent = lastActionIntent ?? 'prefer';
    } else if (nodeMatches.length > 0) {
      intent = lastActionIntent ?? 'prefer';
    } else {
      intent = 'note';
    }

    if (nodeMatches.length === 0) {
      rules.push({
        rawClause: trimmed,
        intent,
        fileKeywords,
        fieldKeywords,
        confidence: fileKeywords.length > 0 || fieldKeywords.length > 0 ? 'keyword' : 'fallback',
      });
      continue;
    }

    for (const nm of nodeMatches) {
      let confidence: 'exact' | 'keyword' | 'fallback';
      if (intent === 'note') {
        confidence = fileKeywords.length > 0 || fieldKeywords.length > 0 ? 'keyword' : 'fallback';
      } else if (nm.confidence === 'exact' && (exactFileMatch || exactFieldMatch)) {
        confidence = 'exact';
      } else if (fileKeywords.length > 0 || fieldKeywords.length > 0) {
        confidence = 'keyword';
      } else {
        confidence = 'fallback';
      }

      rules.push({
        rawClause: trimmed,
        targetNodeId: nm.node.nodeId,
        targetAlias: nm.node.alias,
        intent,
        fileKeywords: [...fileKeywords],
        fieldKeywords: [...fieldKeywords],
        confidence,
      });
    }
  }

  return rules;
}

// ---------------------------------------------------------------------------
// Rule -> File / Field Resolution Helpers
// ---------------------------------------------------------------------------

function expandFieldKeywordAliases(keyword: string): string[] {
  const trimmed = keyword.trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  const out = new Set<string>([trimmed]);

  for (const group of FIELD_SYNONYM_GROUPS) {
    const matchesGroup =
      group.canonical.toLowerCase() === lower ||
      group.terms.some((t) => t.toLowerCase() === lower);
    if (matchesGroup) {
      out.add(group.canonical);
      for (const t of group.terms) {
        out.add(t);
      }
    }
  }
  return Array.from(out);
}

function getStructuredFileKind(relativePath: string): 'xlsx' | 'json' | 'markdown' | null {
  const ext = path.posix.extname(relativePath.toLowerCase());
  if (STRUCTURED_XLSX_EXTS.has(ext)) return 'xlsx';
  if (STRUCTURED_JSON_EXTS.has(ext)) return 'json';
  if (STRUCTURED_MARKDOWN_EXTS.has(ext)) return 'markdown';
  return null;
}

function fileKeywordMatchesPath(keyword: string, relativePath: string): boolean {
  const cleanKw = keyword.replaceAll('\\', '/').trim().toLowerCase();
  if (!cleanKw) return false;
  const lowerRel = relativePath.replaceAll('\\', '/').toLowerCase();
  const lowerBase = path.posix.basename(lowerRel);
  const ext = path.posix.extname(lowerBase);

  if (lowerRel === cleanKw || lowerBase === cleanKw) return true;
  for (const cat of FILE_CATEGORY_RULES) {
    if (cat.keyword === cleanKw || cat.patterns.some((p) => p.toLowerCase() === cleanKw)) {
      if (cat.matchPath(lowerRel, lowerBase, ext)) return true;
    }
  }
  return false;
}

function ruleMatchesFileExplicitly(
  rule: ParsedMergeInstructionRule,
  relativePath: string,
): boolean {
  return rule.fileKeywords.some((kw) => fileKeywordMatchesPath(kw, relativePath));
}

function ruleAppliesAsFieldDirective(
  rule: ParsedMergeInstructionRule,
  relativePath: string,
  fileKind: 'xlsx' | 'json' | 'markdown',
): boolean {
  if (!rule.targetNodeId || rule.fieldKeywords.length === 0) return false;
  if (rule.fileKeywords.length === 0) return true;
  if (ruleMatchesFileExplicitly(rule, relativePath)) return true;

  // Allow mixed clauses like "保留 A 的封面和到达时间" (fileKeywords: ['cover.pptx'], fieldKeywords: ['到达时间'])
  // to apply their field directives to structured files when the referenced fileKeywords are NOT the same structured type!
  const mentionsSameKindFile = rule.fileKeywords.some((kw) => {
    const kwKind = getStructuredFileKind(kw);
    if (kwKind === fileKind) return true;
    if (fileKind === 'xlsx' && kw === 'xlsx') return true;
    if (fileKind === 'json' && kw === 'json') return true;
    if (fileKind === 'markdown' && kw === 'md') return true;
    return false;
  });
  return !mentionsSameKindFile;
}

function ruleAppliesAsWholeFileDirective(
  rule: ParsedMergeInstructionRule,
  relativePath: string,
): boolean {
  if (!rule.targetNodeId || rule.intent === 'note') return false;
  if (!ruleMatchesFileExplicitly(rule, relativePath)) return false;

  const fileKind = getStructuredFileKind(relativePath);
  // Non-structured file explicitly named in fileKeywords -> always whole-file directive
  if (!fileKind) return true;
  // Structured file explicitly named with NO fieldKeywords -> whole-file directive
  if (rule.fieldKeywords.length === 0) return true;
  return false;
}

function buildFieldRuleMaps(
  rules: readonly ParsedMergeInstructionRule[],
  relativePath: string,
  fileKind: 'xlsx' | 'json' | 'markdown',
): {
  preferredByKey: Record<string, string>;
  conflictingPreferredKeys: Set<string>;
  excludedNodesByKey: Map<string, Set<string>>;
} {
  const preferredByKey: Record<string, string> = {};
  const conflictingPreferredKeys = new Set<string>();
  const excludedNodesByKey = new Map<string, Set<string>>();

  for (const rule of rules) {
    if (!ruleAppliesAsFieldDirective(rule, relativePath, fileKind)) continue;
    const nodeId = rule.targetNodeId!;
    for (const rawKw of rule.fieldKeywords) {
      const expanded = expandFieldKeywordAliases(rawKw);
      for (const aliasKey of expanded) {
        if (rule.intent === 'prefer') {
          const existing = preferredByKey[aliasKey];
          if (existing && existing !== nodeId) {
            conflictingPreferredKeys.add(aliasKey);
            delete preferredByKey[aliasKey];
          } else if (!conflictingPreferredKeys.has(aliasKey)) {
            preferredByKey[aliasKey] = nodeId;
          }
        } else if (rule.intent === 'exclude') {
          let set = excludedNodesByKey.get(aliasKey.toLowerCase());
          if (!set) {
            set = new Set<string>();
            excludedNodesByKey.set(aliasKey.toLowerCase(), set);
          }
          set.add(nodeId);
        }
      }
    }
  }

  return { preferredByKey, conflictingPreferredKeys, excludedNodesByKey };
}

function collectExcludedNodesForFieldKeys(
  candidateKeys: readonly string[],
  excludedNodesByKey: ReadonlyMap<string, Set<string>>,
): Set<string> {
  const out = new Set<string>();
  for (const key of candidateKeys) {
    const trimmed = key.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    const direct = excludedNodesByKey.get(lower);
    if (direct) {
      for (const id of direct) out.add(id);
    }
    // Check dot-path leaf/prefix segments and markdown heading keywords
    const parts = lower.split('.').filter(Boolean);
    for (const part of parts) {
      const hit = excludedNodesByKey.get(part);
      if (hit) {
        for (const id of hit) out.add(id);
      }
    }
    for (const [exKey, ids] of excludedNodesByKey.entries()) {
      if (exKey.length >= 2 && lower.includes(exKey)) {
        for (const id of ids) out.add(id);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Human Decision Parsing & Non-Mutating Conflict Detection
// ---------------------------------------------------------------------------

interface ParsedActiveDecision {
  decisionId: string;
  summary: string;
  visitId?: string;
  companyId?: string;
  field?: string;
  fileOrObject?: string;
  decisionValue: string;
}

function parseActiveDecisionForAudit(
  raw: FieldMergeActiveDecision | HumanDecisionRecord,
  now: number,
): ParsedActiveDecision | null {
  if (raw.status === 'retracted' || raw.status === 'conflict') return null;
  if (raw.provenance && raw.provenance !== 'human_verified') return null;
  if (raw.status && !ACTIVE_CONFIRMED_DECISION_STATUSES.has(raw.status)) return null;
  if (typeof raw.expiresAt === 'number' && raw.expiresAt <= now) return null;
  if (raw.supersededBy) return null;

  const value = typeof raw.value === 'string' && raw.value.trim().length > 0 ? raw.value : undefined;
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

  if (d.objectId && (d.field || d.targetObject)) {
    const trimmedObjectId = d.objectId.trim();
    const looksLikeFilePath = /\.[a-z0-9]{1,8}$/i.test(trimmedObjectId);
    const idParts = trimmedObjectId
      .split(/[:/]/)
      .map((p) => p.trim())
      .filter(Boolean);
    const fieldName = (d.field || d.targetObject || '').trim();
    if (
      !looksLikeFilePath &&
      idParts.length === 2 &&
      fieldName &&
      !fieldName.includes(':') &&
      !fieldName.includes('/')
    ) {
      return {
        decisionId: d.decisionId,
        summary: d.summary,
        visitId: idParts[0]!,
        companyId: idParts[1]!,
        field: fieldName,
        decisionValue: value,
      };
    }
    return {
      decisionId: d.decisionId,
      summary: d.summary,
      fileOrObject: trimmedObjectId,
      field: fieldName || undefined,
      decisionValue: value,
    };
  }

  const combined = d.objectId || d.targetObject || '';
  if (combined) {
    const dotSplit = combined.split('.');
    if (dotSplit.length === 2) {
      const idParts = dotSplit[0]!
        .split(/[:/]/)
        .map((p) => p.trim())
        .filter(Boolean);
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
    const triple = combined
      .split(/[:/]/)
      .map((p) => p.trim())
      .filter(Boolean);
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
    return {
      decisionId: d.decisionId,
      summary: d.summary,
      fileOrObject: combined.trim(),
      decisionValue: value,
    };
  }

  return null;
}

function detectXlsxDecisionConflicts(
  workbookPath: string,
  decisions: readonly (FieldMergeActiveDecision | HumanDecisionRecord)[],
  now: number,
  parseWorkbook: FieldMergeSpreadsheetAdapter['parseWorkbook'],
  mapping?: TemplateColumnMapping,
): FieldMergeDecisionConflict[] {
  if (decisions.length === 0) return [];
  let parsed: SpreadsheetParseResult = parseWorkbook(workbookPath, {
    ...(mapping ? { mapping } : {}),
  });
  if (parsed.status !== 'ok' && !mapping) {
    parsed = parseWorkbook(workbookPath, { mapping: DEFAULT_VISIT_TEMPLATE_V2 });
  }
  if (parsed.status !== 'ok') return [];

  const rowMap = new Map<string, SpreadsheetRow>();
  for (const row of parsed.rows) {
    rowMap.set(`${row.visitId}\u0000${row.companyId}`, row);
  }

  const conflicts: FieldMergeDecisionConflict[] = [];
  const seen = new Set<string>();

  for (const raw of decisions) {
    const dec = parseActiveDecisionForAudit(raw, now);
    if (!dec || !dec.visitId || !dec.companyId || !dec.field) continue;
    const row = rowMap.get(`${dec.visitId}\u0000${dec.companyId}`);
    if (!row) continue;
    const actual = row.fields[dec.field] ?? '';
    if (actual !== dec.decisionValue) {
      const dedupeKey = `${dec.decisionId}|${dec.visitId}|${dec.companyId}|${dec.field}|${actual}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      conflicts.push({
        decisionId: dec.decisionId,
        summary: dec.summary,
        visitId: dec.visitId,
        companyId: dec.companyId,
        field: dec.field,
        decisionValue: dec.decisionValue,
        incomingValue: actual,
        message: `与已确认人类决定冲突（${dec.summary}）：对象 ${dec.visitId}/${dec.companyId} 的字段 ${dec.field} 决定为 "${dec.decisionValue}"，合并后结果为 "${actual}"。仅提示差异，绝不自动静默改写。`,
      });
    }
  }
  return conflicts;
}

function lookupJsonDotPath(root: unknown, dotPath: string): { found: boolean; value?: unknown } {
  const segs = dotPath.split('.').filter(Boolean);
  let cur: unknown = root;
  for (const seg of segs) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
      return { found: false };
    }
    const obj = cur as Record<string, unknown>;
    if (!(seg in obj)) return { found: false };
    cur = obj[seg];
  }
  return { found: true, value: cur };
}

function extractInspectableTextFromFile(absPath: string, relativePath: string): string | null {
  const ext = path.posix.extname(relativePath.toLowerCase());
  try {
    const bytes = fs.readFileSync(absPath);
    if (PLAIN_TEXT_AUDIT_EXTS.has(ext)) {
      return bytes.toString('utf8');
    }
    if (OOXML_TEXT_AUDIT_EXTS.has(ext)) {
      // Inspect ZIP XML entries inside .pptx / .docx if valid ZIP; otherwise fallback to UTF-8 probe
      try {
        const entries = readZipBuffer(bytes);
        const xmlTexts: string[] = [];
        for (const [name, buf] of entries.entries()) {
          if (name.toLowerCase().endsWith('.xml')) {
            xmlTexts.push(buf.toString('utf8'));
          }
        }
        if (xmlTexts.length > 0) return xmlTexts.join('\n');
      } catch {
        // Non-ZIP synthetic test fixture (.pptx placeholder text)
      }
      return bytes.toString('utf8');
    }
    // Check if small UTF-8 readable file (<= 1 MiB, zero NUL bytes)
    if (bytes.length <= 1024 * 1024 && !bytes.includes(0)) {
      return bytes.toString('utf8');
    }
  } catch {
    return null;
  }
  return null;
}

function detectFileDecisionConflicts(
  absPath: string,
  relativePath: string,
  decisions: readonly (FieldMergeActiveDecision | HumanDecisionRecord)[],
  now: number,
  parseWorkbook: FieldMergeSpreadsheetAdapter['parseWorkbook'],
  mapping?: TemplateColumnMapping,
): FieldMergeDecisionConflict[] {
  if (decisions.length === 0) return [];
  const ext = path.posix.extname(relativePath.toLowerCase());

  if (STRUCTURED_XLSX_EXTS.has(ext)) {
    return detectXlsxDecisionConflicts(absPath, decisions, now, parseWorkbook, mapping);
  }

  const conflicts: FieldMergeDecisionConflict[] = [];
  const lowerRel = relativePath.toLowerCase();
  const lowerBase = path.posix.basename(lowerRel);

  if (STRUCTURED_JSON_EXTS.has(ext)) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    } catch {
      return [];
    }
    for (const raw of decisions) {
      const dec = parseActiveDecisionForAudit(raw, now);
      if (!dec) continue;
      const targetsFile =
        dec.fileOrObject &&
        (dec.fileOrObject.toLowerCase() === lowerRel ||
          dec.fileOrObject.toLowerCase() === lowerBase);
      if (!targetsFile || !dec.field) continue;
      const found = lookupJsonDotPath(parsedJson, dec.field);
      const actualStr = found.found
        ? typeof found.value === 'string'
          ? found.value
          : JSON.stringify(found.value)
        : '(missing)';
      if (actualStr !== dec.decisionValue) {
        conflicts.push({
          decisionId: dec.decisionId,
          summary: dec.summary,
          visitId: relativePath,
          companyId: 'json',
          field: dec.field,
          decisionValue: dec.decisionValue,
          incomingValue: actualStr,
          message: `与已确认人类决定冲突（${dec.summary}）：文件 ${relativePath} 字段 ${dec.field} 决定为 "${dec.decisionValue}"，合并后结果为 "${actualStr}"。`,
        });
      }
    }
    return conflicts;
  }

  // Complex / Markdown / OOXML files: check decisions explicitly targeting this file
  const inspectable = extractInspectableTextFromFile(absPath, relativePath);
  if (inspectable === null) return [];

  for (const raw of decisions) {
    const dec = parseActiveDecisionForAudit(raw, now);
    if (!dec) continue;
    const objLower = (dec.fileOrObject ?? '').toLowerCase();
    const fieldLower = (dec.field ?? '').toLowerCase();
    const targetsThisFile =
      (objLower && (objLower === lowerRel || objLower === lowerBase || lowerRel.includes(objLower))) ||
      (fieldLower && (fieldLower === lowerRel || fieldLower === lowerBase));

    if (!targetsThisFile) continue;
    if (!inspectable.includes(dec.decisionValue)) {
      conflicts.push({
        decisionId: dec.decisionId,
        summary: dec.summary,
        visitId: relativePath,
        companyId: dec.fileOrObject ?? 'file',
        field: dec.field ?? 'content',
        decisionValue: dec.decisionValue,
        incomingValue: '(未在合并输出中检测到该约定内容)',
        message: `与已确认人类决定冲突（${dec.summary}）：文件 ${relativePath} 未保留已确认内容 "${dec.decisionValue}"，请人工审阅后再确认合入。`,
      });
    }
  }

  return conflicts;
}

function deduplicateDecisionConflicts(
  conflicts: readonly FieldMergeDecisionConflict[],
): FieldMergeDecisionConflict[] {
  const out: FieldMergeDecisionConflict[] = [];
  const seen = new Set<string>();
  for (const c of conflicts) {
    const key = `${c.decisionId}|${c.visitId}|${c.companyId}|${c.field}|${c.incomingValue}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...c });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public Sanitization Helpers (ZERO hostPath / privateStagingDir)
// ---------------------------------------------------------------------------

function cloneFilePlanItem(item: MultiNodeFilePlanItem): MultiNodeFilePlanItem {
  return {
    ...item,
    changedByNodeIds: [...item.changedByNodeIds],
    ...(item.xlsxCellPlans ? { xlsxCellPlans: item.xlsxCellPlans.map((c) => ({ ...c })) } : {}),
    ...(item.structuredSectionPlans
      ? {
          structuredSectionPlans: item.structuredSectionPlans.map((s) => ({
            ...s,
            nodeValues: { ...s.nodeValues },
          })),
        }
      : {}),
  };
}

function cloneSlotPublicView(
  slot: AgentMergeStagingSlotPublicView,
): AgentMergeStagingSlotPublicView {
  return {
    ...slot,
    readOnlyInputPaths: { ...slot.readOnlyInputPaths },
    mandatoryConstraints: [...slot.mandatoryConstraints],
    expectedRelativeFiles: [...slot.expectedRelativeFiles],
    ...(slot.submittedBy ? { submittedBy: { ...slot.submittedBy } } : {}),
    ...(slot.verifiedFileDiffs
      ? {
          verifiedFileDiffs: slot.verifiedFileDiffs.map((d) => ({
            ...d,
            ...(d.previewLines ? { previewLines: [...d.previewLines] } : {}),
          })),
        }
      : {}),
    ...(slot.totalVerifiedDiffCount !== undefined
      ? { totalVerifiedDiffCount: slot.totalVerifiedDiffCount }
      : {}),
    ...(slot.noEffectiveChanges !== undefined
      ? { noEffectiveChanges: slot.noEffectiveChanges }
      : {}),
    ...(slot.approvalToken ? { approvalToken: slot.approvalToken } : {}),
    ...(slot.frozenCandidateDigest ? { frozenCandidateDigest: slot.frozenCandidateDigest } : {}),
    ...(slot.verifiedAt !== undefined ? { verifiedAt: slot.verifiedAt } : {}),
    ...(slot.verifiedActiveDecisionIds
      ? { verifiedActiveDecisionIds: [...slot.verifiedActiveDecisionIds] }
      : {}),
    ...(slot.verifiedDependencyDigests
      ? { verifiedDependencyDigests: { ...slot.verifiedDependencyDigests } }
      : {}),
  };
}

const PREVIEWABLE_TEXT_EXTS = new Set([
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.tsv',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.html',
  '.css',
  '.xml',
]);

function buildSanitizedFileDiffPreview(
  relativePath: string,
  status: 'added' | 'modified' | 'deleted' | 'unchanged',
  outputAbsPath: string | null,
  targetAbsPath: string | null,
): VerifiedMergeSlotFileDiff {
  if (status === 'deleted') {
    return {
      relativePath,
      status,
      summary: '相对主线已删除',
    };
  }
  if (!outputAbsPath) {
    return {
      relativePath,
      status,
      summary: status === 'added' ? '相对主线新增' : '相对主线已修改',
    };
  }
  let outSize = 0;
  try {
    outSize = fs.lstatSync(outputAbsPath).size;
  } catch {
    outSize = 0;
  }
  const ext = path.extname(relativePath).toLowerCase();
  if (!PREVIEWABLE_TEXT_EXTS.has(ext) || outSize > 256 * 1024) {
    return {
      relativePath,
      status,
      summary: `${status === 'added' ? '新增' : '修改'}文件（${outSize} bytes）`,
    };
  }
  try {
    const outText = fs.readFileSync(outputAbsPath, 'utf8');
    const outLines = outText.split(/\r?\n/);
    if (status === 'added' || !targetAbsPath) {
      const previewLines = outLines
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .slice(0, 5)
        .map((l) => sanitizeTrajectoryText(`+ ${l}`, 140));
      return {
        relativePath,
        status,
        summary: `新增文本文件（${outLines.length} 行）`,
        ...(previewLines.length > 0 ? { previewLines } : {}),
      };
    }
    const targetLines = fs.readFileSync(targetAbsPath, 'utf8').split(/\r?\n/);
    const targetSet = new Set(targetLines.map((l) => l.trim()).filter((l) => l.length > 0));
    const addedOrChangedLines: string[] = [];
    for (const raw of outLines) {
      const trimmed = raw.trim();
      if (!trimmed || targetSet.has(trimmed)) continue;
      addedOrChangedLines.push(sanitizeTrajectoryText(`+ ${trimmed}`, 140));
      if (addedOrChangedLines.length >= 5) break;
    }
    if (addedOrChangedLines.length === 0) {
      for (const raw of outLines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        addedOrChangedLines.push(sanitizeTrajectoryText(`~ ${trimmed}`, 140));
        if (addedOrChangedLines.length >= 4) break;
      }
    }
    return {
      relativePath,
      status,
      summary: `已语义更新（${targetLines.length} 行 → ${outLines.length} 行）`,
      ...(addedOrChangedLines.length > 0 ? { previewLines: addedOrChangedLines } : {}),
    };
  } catch {
    return {
      relativePath,
      status,
      summary: `${status === 'added' ? '新增' : '修改'}文件（${outSize} bytes）`,
    };
  }
}

export function sanitizeMultiNodeMergePlanForPublic(
  plan: MultiNodeMergePlan,
): MultiNodeMergePlan {
  const copy: MultiNodeMergePlan = {
    version: 1,
    mergeId: plan.mergeId,
    ...(plan.taskId ? { taskId: plan.taskId } : {}),
    ...(plan.planRevision !== undefined ? { planRevision: plan.planRevision } : {}),
    ...(plan.mergeMode ? { mergeMode: plan.mergeMode } : {}),
    targetGrantId: plan.targetGrantId,
    targetMountName: plan.targetMountName,
    targetBranchId: plan.targetBranchId,
    targetHeadNodeId: plan.targetHeadNodeId,
    baseNodeId: plan.baseNodeId,
    ...(plan.baseResolutionMode ? { baseResolutionMode: plan.baseResolutionMode } : {}),
    selectedNodes: plan.selectedNodes.map((n) => ({ ...n })),
    instruction: plan.instruction,
    parsedRules: plan.parsedRules.map((r) => ({
      ...r,
      fileKeywords: [...r.fileKeywords],
      fieldKeywords: [...r.fieldKeywords],
    })),
    filePlans: plan.filePlans.map(cloneFilePlanItem),
    decisionConflicts: plan.decisionConflicts.map((c) => ({ ...c })),
    layerCounts: { ...plan.layerCounts },
    requiresAgentSlot: plan.requiresAgentSlot,
    ...(plan.agentMergeSlot ? { agentMergeSlot: cloneSlotPublicView(plan.agentMergeSlot) } : {}),
    ...(plan.approvalToken ? { approvalToken: plan.approvalToken } : {}),
    ...(plan.dependencyDigests ? { dependencyDigests: { ...plan.dependencyDigests } } : {}),
    ...(plan.staleReasons && plan.staleReasons.length > 0
      ? { staleReasons: [...plan.staleReasons] }
      : {}),
    status: plan.status,
    ...(plan.committedNodeId ? { committedNodeId: plan.committedNodeId } : {}),
    ...(plan.committedTxId ? { committedTxId: plan.committedTxId } : {}),
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
  return copy;
}

const MAX_AUDITED_DEPENDENCY_FILES = 256;

function isRealDirectoryNoSymlink(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(path.resolve(dirPath));
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isDecisionActiveVerified(
  raw: FieldMergeActiveDecision | HumanDecisionRecord,
  now: number,
): boolean {
  if (!raw || typeof raw.decisionId !== 'string' || !raw.decisionId.trim()) return false;
  if (raw.status === 'retracted' || raw.status === 'conflict') return false;
  if (raw.provenance && raw.provenance !== 'human_verified') return false;
  if (raw.status && !ACTIVE_CONFIRMED_DECISION_STATUSES.has(raw.status)) return false;
  if (typeof raw.expiresAt === 'number' && raw.expiresAt <= now) return false;
  if (raw.supersededBy) return false;
  return true;
}

function extractActiveDecisionIds(
  decisions: readonly (FieldMergeActiveDecision | HumanDecisionRecord)[],
  now: number,
): string[] {
  const ids = new Set<string>();
  for (const d of decisions) {
    if (isDecisionActiveVerified(d, now)) {
      ids.add(d.decisionId);
    }
  }
  return Array.from(ids).sort();
}

function formatMandatoryConstraintsFromDecisions(
  decisions: readonly (FieldMergeActiveDecision | HumanDecisionRecord)[],
  now: number,
): string[] {
  const out: string[] = [];
  for (const raw of decisions) {
    if (!isDecisionActiveVerified(raw, now)) continue;
    const objSuffix = raw.objectId
      ? ` [对象: ${raw.objectId}${raw.targetObject ? `.${raw.targetObject}` : ''}${raw.value ? `=${raw.value}` : ''}]`
      : raw.value
        ? ` [约定值: ${raw.value}]`
        : '';
    out.push(`[${raw.decisionId}] ${raw.summary}${objSuffix}`);
  }
  return out;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Computes SHA-256 digests of non-written context/dependency files in the live workspace
 * (e.g., `theme.json`, config/doc companions) so Stage 7.3 P1-1 detects post-verify drift.
 */
function computeWorkspaceDependencyDigestsFromScan(
  liveFiles: ReadonlyMap<string, ScannedFileInfo>,
  writeSetPaths: ReadonlySet<string>,
): Record<string, string> {
  const candidates: Array<{ rel: string; sha256: string; priority: number }> = [];
  for (const [rel, info] of liveFiles.entries()) {
    if (writeSetPaths.has(rel)) continue;
    const ext = path.extname(rel).toLowerCase();
    const priority =
      PLAIN_TEXT_AUDIT_EXTS.has(ext) ||
      STRUCTURED_XLSX_EXTS.has(ext) ||
      OOXML_TEXT_AUDIT_EXTS.has(ext)
        ? 0
        : 1;
    candidates.push({ rel, sha256: info.sha256, priority });
  }
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  });
  const selected = candidates.slice(0, MAX_AUDITED_DEPENDENCY_FILES);
  selected.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const out: Record<string, string> = {};
  for (const item of selected) {
    out[item.rel] = item.sha256;
  }
  return out;
}

function detectDependencyDigestDrifts(
  targetHostPath: string,
  expectedDigests: Readonly<Record<string, string>> | undefined,
  excludeWriteSet: ReadonlySet<string>,
): string[] {
  if (!expectedDigests) return [];
  const drifted: string[] = [];
  const keys = Object.keys(expectedDigests).sort();
  for (const rel of keys) {
    if (excludeWriteSet.has(rel)) continue;
    const expectedSha = expectedDigests[rel];
    if (!expectedSha) continue;
    let absPath: string;
    try {
      absPath = assertNoSymlinkPathInsideRoot(targetHostPath, rel);
    } catch {
      drifted.push(`${rel}（路径不可用）`);
      continue;
    }
    try {
      const actual = sha256RegularFileNoFollow(absPath);
      if (actual.sha256 !== expectedSha) {
        drifted.push(`${rel}（内容已变更）`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        drifted.push(`${rel}（文件已删除）`);
      } else {
        drifted.push(`${rel}（无法校验）`);
      }
    }
  }
  return drifted;
}

function verifyFrozenCandidateBundleOnDisk(
  bundle: FrozenCandidateBundle | undefined,
  requiredRelativePaths?: readonly string[],
): { valid: boolean; reason?: string } {
  if (!bundle || !bundle.approvalToken || !bundle.candidateDir || !bundle.frozenCandidateDigest) {
    return { valid: false, reason: '冻结的不可变候选产物元数据缺失' };
  }
  if (!isRealDirectoryNoSymlink(bundle.candidateDir)) {
    return { valid: false, reason: '冻结的不可变候选目录缺失或非法' };
  }
  const filesRoot = path.join(bundle.candidateDir, 'files');
  if (!isRealDirectoryNoSymlink(filesRoot)) {
    return { valid: false, reason: '冻结的不可变候选 files/ 目录缺失' };
  }

  const normalizedManifest: Record<string, { sha256: string; size: number }> = {};
  const recordedPaths = Object.keys(bundle.files).sort();
  for (const rel of recordedPaths) {
    const entry = bundle.files[rel]!;
    let absPath: string;
    try {
      absPath = assertNoSymlinkPathInsideRoot(filesRoot, rel);
    } catch {
      return { valid: false, reason: `冻结候选路径不安全：${rel}` };
    }
    try {
      const actual = sha256RegularFileNoFollow(absPath);
      if (actual.sha256 !== entry.sha256 || actual.size !== entry.size) {
        return { valid: false, reason: `冻结候选文件校验和不一致（可能被篡改）：${rel}` };
      }
      normalizedManifest[rel] = { sha256: actual.sha256, size: actual.size };
    } catch {
      return { valid: false, reason: `冻结候选文件缺失或不可读：${rel}` };
    }
  }

  const recomputedDigest = computeCanonicalDigest(normalizedManifest);
  if (recomputedDigest !== bundle.frozenCandidateDigest) {
    return { valid: false, reason: '冻结候选包总体摘要校验失败' };
  }

  if (requiredRelativePaths) {
    for (const rel of requiredRelativePaths) {
      const norm = normalizeSafeRelativePath(rel);
      if (!norm || !bundle.files[norm]) {
        return { valid: false, reason: `冻结候选包不包含所选 Layer 3 文件：${rel}` };
      }
    }
  }

  return { valid: true };
}

function compactTerminalRecordForDisk(
  rec: StoredMergeRecord,
  aggressive: boolean,
): StoredMergeRecord {
  const isTerminal = rec.plan.status === 'committed' || rec.plan.status === 'cancelled';
  if (!isTerminal) return rec;

  const planCopy: MultiNodeMergePlan = {
    ...rec.plan,
    filePlans: rec.plan.filePlans.map((fp) => {
      if (!aggressive) return cloneFilePlanItem(fp);
      return {
        relativePath: fp.relativePath,
        layer: fp.layer,
        action: fp.action,
        changedByNodeIds: [...fp.changedByNodeIds],
        ...(fp.chosenNodeId ? { chosenNodeId: fp.chosenNodeId } : {}),
        ...(fp.chosenAlias ? { chosenAlias: fp.chosenAlias } : {}),
        reason: fp.reason,
        selected: fp.selected,
        conflictCount: fp.conflictCount,
      };
    }),
    decisionConflicts: aggressive ? [] : rec.plan.decisionConflicts.map((c) => ({ ...c })),
    ...(rec.plan.agentMergeSlot
      ? {
          agentMergeSlot: (() => {
            const slotCopy = cloneSlotPublicView(rec.plan.agentMergeSlot);
            delete slotCopy.approvalToken;
            delete slotCopy.verifiedDependencyDigests;
            if (aggressive) {
              delete slotCopy.verifiedFileDiffs;
              delete slotCopy.handoffPrompt;
            } else if (slotCopy.verifiedFileDiffs) {
              slotCopy.verifiedFileDiffs = slotCopy.verifiedFileDiffs.map((d) => ({
                relativePath: d.relativePath,
                status: d.status,
                summary: d.summary,
              }));
            }
            return slotCopy;
          })(),
        }
      : {}),
  };
  delete planCopy.approvalToken;
  delete planCopy.dependencyDigests;

  return {
    plan: planCopy,
    targetHostPath: rec.targetHostPath,
    targetMountName: rec.targetMountName,
    frozenSnapshotDirs: {},
    frozenDirsByAlias: {},
    baselineTargetDigests: {},
    baselineTargetDirDigest: rec.baselineTargetDirDigest,
    capturedDecisions: [],
    explicitXlsxChoices: {},
    explicitJsonChoices: {},
    explicitMdChoices: {},
    explicitFileChoices: {},
    stagedCandidateFiles: {},
  };
}

function serializeMergeRegistryWithinLimit(
  orderedRecords: readonly StoredMergeRecord[],
  maxBytes: number,
): { payload: Buffer; prunedTerminalMergeIds: string[] } {
  const prunedTerminalMergeIds: string[] = [];

  // Stage 0: always compact terminal records (strip previewLines & bulky cached snapshots)
  const stage0: PersistedMergeRegistryFile = {
    version: 1,
    records: orderedRecords.map((r) => compactTerminalRecordForDisk(r, false)),
  };
  let buf = Buffer.from(`${JSON.stringify(stage0, null, 2)}\n`, 'utf8');
  if (buf.length <= maxBytes) {
    return { payload: buf, prunedTerminalMergeIds };
  }

  // Stage 1: drop pretty indentation whitespace
  buf = Buffer.from(`${JSON.stringify(stage0)}\n`, 'utf8');
  if (buf.length <= maxBytes) {
    return { payload: buf, prunedTerminalMergeIds };
  }

  // Stage 2: aggressive compaction on terminal records (strip cell plans / verifiedFileDiffs arrays while keeping counts)
  let workingRecords = orderedRecords.map((r) => compactTerminalRecordForDisk(r, true));
  buf = Buffer.from(`${JSON.stringify({ version: 1, records: workingRecords })}\n`, 'utf8');
  if (buf.length <= maxBytes) {
    return { payload: buf, prunedTerminalMergeIds };
  }

  // Stage 3: progressively prune oldest terminal records (never drop active non-terminal plans)
  const terminalOrdered = workingRecords
    .filter((r) => r.plan.status === 'committed' || r.plan.status === 'cancelled')
    .sort((a, b) => a.plan.updatedAt - b.plan.updatedAt);

  for (const term of terminalOrdered) {
    prunedTerminalMergeIds.push(term.plan.mergeId);
    workingRecords = workingRecords.filter((r) => r.plan.mergeId !== term.plan.mergeId);
    buf = Buffer.from(`${JSON.stringify({ version: 1, records: workingRecords })}\n`, 'utf8');
    if (buf.length <= maxBytes) {
      return { payload: buf, prunedTerminalMergeIds };
    }
  }

  throw new MultiNodeMergeError(
    'INVALID_STORE',
    `Merge registry payload (${buf.length} bytes) exceeds symmetric limit (${maxBytes} bytes)`,
  );
}

function clonePlanForHost(plan: MultiNodeMergePlan): MultiNodeMergePlan {
  const base = sanitizeMultiNodeMergePlanForPublic(plan);
  if (plan.privateStagingDir) {
    base.privateStagingDir = plan.privateStagingDir;
  }
  return base;
}

// ---------------------------------------------------------------------------
// Fallback DAG LCA Resolver (when ProcessTreePort omits findLowestCommonAncestorDetailed)
// ---------------------------------------------------------------------------

function resolveLowestCommonAncestorDetailedFallback(
  processTree: MultiNodeProcessTreePort,
  nodeIds: readonly string[],
): LowestCommonAncestorDetailedResult {
  const uniqueIds = [...new Set(nodeIds.filter((id) => typeof id === 'string' && id.trim()))];
  if (uniqueIds.length === 0) {
    return { lca: null, mode: 'disjoint_side_by_side', candidates: [] };
  }

  const collectAncestorDistances = (startId: string): Map<string, number> => {
    const dist = new Map<string, number>();
    const queue: Array<{ id: string; d: number }> = [{ id: startId, d: 0 }];
    dist.set(startId, 0);
    while (queue.length > 0) {
      const { id, d } = queue.shift()!;
      const node = processTree.getNode(id, { includeThumbnail: false });
      if (!node) continue;
      const parents: string[] = [];
      if (node.parentNodeId) parents.push(node.parentNodeId);
      if (node.mergeParentNodeIds) {
        for (const mp of node.mergeParentNodeIds) {
          if (mp) parents.push(mp);
        }
      }
      for (const p of parents) {
        if (dist.has(p)) continue;
        dist.set(p, d + 1);
        queue.push({ id: p, d: d + 1 });
      }
    }
    return dist;
  };

  const distMaps = uniqueIds.map(collectAncestorDistances);
  const first = distMaps[0]!;
  const common: ProcessTreeNode[] = [];
  for (const cid of first.keys()) {
    if (!distMaps.every((m) => m.has(cid))) continue;
    const node = processTree.getNode(cid, { includeThumbnail: false });
    if (node && node.kind === 'sealed' && node.sharedFolderSnapshots.length > 0) {
      common.push(node);
    }
  }
  if (common.length === 0) {
    return { lca: null, mode: 'disjoint_side_by_side', candidates: [] };
  }

  const commonSet = new Set(common.map((n) => n.nodeId));
  const dominated = new Set<string>();
  for (const cand of common) {
    const ancs = collectAncestorDistances(cand.nodeId);
    for (const other of ancs.keys()) {
      if (other !== cand.nodeId && commonSet.has(other)) {
        dominated.add(other);
      }
    }
  }
  const minimal = common.filter((n) => !dominated.has(n.nodeId));
  const pool = minimal.length > 0 ? minimal : common;
  pool.sort((a, b) => {
    const aMax = Math.max(...distMaps.map((m) => m.get(a.nodeId)!));
    const bMax = Math.max(...distMaps.map((m) => m.get(b.nodeId)!));
    if (aMax !== bMax) return aMax - bMax;
    const aSum = distMaps.reduce((acc, m) => acc + m.get(a.nodeId)!, 0);
    const bSum = distMaps.reduce((acc, m) => acc + m.get(b.nodeId)!, 0);
    if (aSum !== bSum) return aSum - bSum;
    if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
    if (a.seq !== b.seq) return b.seq - a.seq;
    return a.nodeId.localeCompare(b.nodeId);
  });
  const mode: MergeBaseResolutionMode = pool.length === 1 ? 'unique_lca' : 'ambiguous_lca';
  return {
    lca: pool[0] ?? null,
    mode,
    candidates: pool,
  };
}

// ---------------------------------------------------------------------------
// 2. Multi-Node Merge Orchestrator
// ---------------------------------------------------------------------------

export class MultiNodeMergeOrchestrator {
  readonly stagingDir: string;
  readonly storePath: string;
  private readonly processTree?: MultiNodeProcessTreePort;
  private readonly timeMachine?: MultiNodeTimeMachinePort;
  private readonly mountTable?: MultiNodeMountTablePort;
  private readonly operationLog?: HostOperationLogPort;
  private readonly humanDecisions?: MultiNodeHumanDecisionPort;
  private readonly resolveGrant?: (grantId: string) => SharedFolderGrant | null | undefined;
  private readonly resolveExtraSnapshotDir?: (
    grantId: string,
    snapshotId: string,
    node?: ProcessTreeNode,
  ) => string | null | undefined;
  private readonly defaultVerifyGrantValid?: (
    grantId: string,
    expectedGrantGeneration?: number,
  ) => GrantValidityCheckResult;
  private readonly spreadsheetAdapter: FieldMergeSpreadsheetAdapter;
  private readonly structuredDiffHelpers: MultiNodeStructuredDiffPort;
  private readonly maxRegistryBytes: number;
  private readonly now: () => number;

  private readonly records = new Map<string, StoredMergeRecord>();
  private readonly order: string[] = [];

  constructor(opts: MultiNodeMergeOrchestratorOptions = {}) {
    this.stagingDir = assertPersistentNonCachePath(
      opts.stagingDir ?? DEFAULT_MERGE_STAGING_DIR,
      'multi-node-merge stagingDir',
    );
    this.storePath = assertPersistentNonCachePath(
      opts.storePath ?? path.join(this.stagingDir, 'plans.json'),
      'multi-node-merge storePath',
    );
    this.processTree = opts.processTree;
    this.timeMachine = opts.timeMachine;
    this.mountTable = opts.mountTable;
    this.operationLog = opts.operationLog;
    this.humanDecisions = opts.humanDecisions;
    this.resolveGrant = opts.resolveGrant;
    this.resolveExtraSnapshotDir = opts.resolveExtraSnapshotDir;
    this.defaultVerifyGrantValid = opts.verifyGrantValid;
    this.spreadsheetAdapter = opts.spreadsheetAdapter ?? DEFAULT_FIELD_MERGE_SPREADSHEET_ADAPTER;
    this.structuredDiffHelpers = opts.structuredDiffHelpers ?? DEFAULT_STRUCTURED_DIFF_PORT;
    this.maxRegistryBytes =
      typeof opts.maxRegistryBytes === 'number' &&
      Number.isFinite(opts.maxRegistryBytes) &&
      opts.maxRegistryBytes >= 1024
        ? Math.floor(opts.maxRegistryBytes)
        : MAX_MERGE_REGISTRY_BYTES;
    this.now = opts.now ?? (() => Date.now());

    ensurePrivateUserDir(this.stagingDir);
    ensurePrivateUserDir(path.dirname(this.storePath));
    this.loadFromDisk();
  }

  private mintApprovalToken(): string {
    return `appr_${this.now().toString(36)}_${crypto.randomBytes(12).toString('hex')}`;
  }

  private appendStaleReason(plan: MultiNodeMergePlan, reason: string): void {
    const clean = sanitizeTrajectoryText(reason, 280);
    if (!clean) return;
    if (!plan.staleReasons) {
      plan.staleReasons = [clean];
    } else if (!plan.staleReasons.includes(clean)) {
      plan.staleReasons.push(clean);
    }
  }

  private bumpPlanRevision(plan: MultiNodeMergePlan): number {
    plan.planRevision = (plan.planRevision ?? 0) + 1;
    return plan.planRevision;
  }

  private invalidatePlanApproval(
    rec: StoredMergeRecord,
    opts?: {
      reason?: string;
      clearFrozenCandidate?: boolean;
      downgradeSlotStatus?: boolean;
    },
  ): void {
    delete rec.plan.approvalToken;
    if (rec.plan.agentMergeSlot) {
      delete rec.plan.agentMergeSlot.approvalToken;
    }
    if (opts?.clearFrozenCandidate) {
      if (rec.frozenCandidateBundle?.candidateDir) {
        removeStagingSubtreeSafe(rec.frozenCandidateBundle.candidateDir);
      }
      delete rec.frozenCandidateBundle;
      if (rec.plan.agentMergeSlot) {
        delete rec.plan.agentMergeSlot.frozenCandidateDigest;
        delete rec.plan.agentMergeSlot.verifiedAt;
        delete rec.plan.agentMergeSlot.verifiedActiveDecisionIds;
        delete rec.plan.agentMergeSlot.verifiedDependencyDigests;
      }
    }
    if (opts?.downgradeSlotStatus && rec.plan.agentMergeSlot?.status === 'verified_ready') {
      rec.plan.agentMergeSlot.status = rec.plan.agentMergeSlot.submittedSummary
        ? 'agent_submitted'
        : 'open';
      rec.plan.agentMergeSlot.updatedAt = this.now();
    }
    if (opts?.reason) {
      this.appendStaleReason(rec.plan, opts.reason);
    }
    this.bumpPlanRevision(rec.plan);
    rec.plan.updatedAt = this.now();
  }

  private loadFromDisk(): void {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(this.storePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new MultiNodeMergeError(
        'INVALID_STORE',
        `Refusing unsafe merge registry (symlink or non-file): ${this.storePath}`,
      );
    }
    if (typeof process.getuid === 'function' && (lst.mode & 0o077) !== 0) {
      throw new MultiNodeMergeError(
        'INVALID_STORE',
        `Merge registry has overly broad permissions (0${(lst.mode & 0o777).toString(8)}); expected 0600`,
      );
    }
    if (lst.size > this.maxRegistryBytes) {
      throw new MultiNodeMergeError(
        'INVALID_STORE',
        `Merge registry exceeds ${this.maxRegistryBytes} bytes`,
      );
    }
    const raw = fs.readFileSync(this.storePath, 'utf8');
    let parsed: Partial<PersistedMergeRegistryFile>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedMergeRegistryFile>;
    } catch (err) {
      throw new MultiNodeMergeError(
        'INVALID_STORE',
        `Corrupted merge registry JSON: ${(err as Error).message}`,
      );
    }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) {
      throw new MultiNodeMergeError('INVALID_STORE', 'Invalid merge registry schema');
    }
    for (const rec of parsed.records) {
      if (!rec?.plan?.mergeId) continue;
      if (rec.plan.planRevision === undefined) {
        rec.plan.planRevision = 1;
      }

      // Stage 7.3 P0-3: Validate non-terminal slotHostPaths & frozenCandidateBundle on restart
      const isTerminal = rec.plan.status === 'committed' || rec.plan.status === 'cancelled';
      if (!isTerminal) {
        const slot = rec.plan.agentMergeSlot;
        let invalidatedOnRestart = false;

        if (rec.slotHostPaths) {
          const slotDirsValid =
            isRealDirectoryNoSymlink(rec.slotHostPaths.slotRootDir) &&
            isRealDirectoryNoSymlink(rec.slotHostPaths.outputDir);
          if (!slotDirsValid) {
            delete rec.slotHostPaths;
            invalidatedOnRestart = true;
          }
        }

        if (slot?.status === 'verified_ready' || rec.frozenCandidateBundle) {
          const selectedLayer3Paths = rec.plan.filePlans
            .filter((fp) => fp.selected && fp.layer === 'agent_semantic_slot')
            .map((fp) => fp.relativePath);
          const check = verifyFrozenCandidateBundleOnDisk(
            rec.frozenCandidateBundle,
            selectedLayer3Paths,
          );
          if (!check.valid) {
            delete rec.frozenCandidateBundle;
            delete rec.plan.approvalToken;
            if (slot) {
              delete slot.approvalToken;
              delete slot.frozenCandidateDigest;
              delete slot.verifiedAt;
              if (slot.status === 'verified_ready') {
                slot.status = slot.submittedSummary ? 'agent_submitted' : 'open';
              }
            }
            this.appendStaleReason(
              rec.plan,
              `重启恢复检测到不可变冻结候选失效（${check.reason ?? '文件缺失'}），请重新核验后再确认合入`,
            );
            invalidatedOnRestart = true;
          }
        }

        if (invalidatedOnRestart) {
          if (!rec.plan.staleReasons || rec.plan.staleReasons.length === 0) {
            this.appendStaleReason(
              rec.plan,
              '重启恢复检测到隔离融合槽目录缺失或已失效，请重新打开融合槽并核验',
            );
          }
          delete rec.plan.approvalToken;
          if (slot) {
            delete slot.approvalToken;
            if (slot.status === 'verified_ready') {
              slot.status = slot.submittedSummary ? 'agent_submitted' : 'open';
            }
          }
          this.recomputePlanSummaryStatus(rec.plan);
        }
      }

      this.records.set(rec.plan.mergeId, rec);
      if (!this.order.includes(rec.plan.mergeId)) {
        this.order.push(rec.plan.mergeId);
      }
    }
  }

  private persistRegistry(): void {
    const orderedRecords = this.order
      .map((id) => this.records.get(id))
      .filter((r): r is StoredMergeRecord => Boolean(r));
    const { payload, prunedTerminalMergeIds } = serializeMergeRegistryWithinLimit(
      orderedRecords,
      this.maxRegistryBytes,
    );
    writeFileAtomicSync(this.storePath, payload, { mode: 0o600, privateDirCheck: true });
    if (prunedTerminalMergeIds.length > 0) {
      const prunedSet = new Set(prunedTerminalMergeIds);
      for (const id of prunedTerminalMergeIds) {
        this.records.delete(id);
      }
      for (let i = this.order.length - 1; i >= 0; i -= 1) {
        if (prunedSet.has(this.order[i]!)) {
          this.order.splice(i, 1);
        }
      }
    }
  }

  getPlan(mergeId: string, opts?: { includeInternalPaths?: boolean }): MultiNodeMergePlan | null {
    const rec = this.records.get(mergeId);
    if (!rec) return null;
    return opts?.includeInternalPaths ? clonePlanForHost(rec.plan) : sanitizeMultiNodeMergePlanForPublic(rec.plan);
  }

  listPlans(opts?: { includeInternalPaths?: boolean }): MultiNodeMergePlan[] {
    const out: MultiNodeMergePlan[] = [];
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const rec = this.records.get(this.order[i]!);
      if (!rec) continue;
      out.push(
        opts?.includeInternalPaths
          ? clonePlanForHost(rec.plan)
          : sanitizeMultiNodeMergePlanForPublic(rec.plan),
      );
    }
    return out;
  }

  /** Host-internal accessor for Layer 3 staging slot paths (NEVER expose to Guest or MCP). */
  getAgentMergeSlotHostPaths(mergeId: string): AgentMergeSlotHostPaths | null {
    const rec = this.records.get(mergeId);
    if (!rec?.slotHostPaths) return null;
    return {
      ...rec.slotHostPaths,
      inputDirsByAlias: { ...rec.slotHostPaths.inputDirsByAlias },
    };
  }

  private resolveComparableSealedNode(nodeId: string): ProcessTreeNode | null {
    if (!this.processTree) return null;
    const node = this.processTree.getNode(nodeId, { includeThumbnail: false });
    if (!node) return null;
    if (node.kind === 'sealed' && node.sharedFolderSnapshots.length > 0) return node;
    if (node.fileBaseNodeId) {
      const base = this.processTree.getNode(node.fileBaseNodeId, { includeThumbnail: false });
      if (base && base.kind === 'sealed' && base.sharedFolderSnapshots.length > 0) return base;
    }
    return node;
  }

  private async freezeNodeSnapshotToDir(
    nodeId: string | null,
    grantId: string,
    dstDir: string,
    overrideDir?: string,
  ): Promise<void> {
    if (overrideDir) {
      copyDirectoryNonSymlinkSafe(overrideDir, dstDir, { dirMode: 0o700, fileMode: 0o600 });
      return;
    }
    if (!nodeId || !this.processTree || !this.timeMachine) {
      throw new MultiNodeMergeError(
        'SNAPSHOT_UNAVAILABLE',
        `Cannot materialize snapshot for node "${String(nodeId)}": missing processTree/timeMachine or snapshotDirOverrides`,
      );
    }
    const sealed = this.resolveComparableSealedNode(nodeId);
    if (!sealed) {
      throw new MultiNodeMergeError('NODE_NOT_FOUND', `Process tree node not found: "${nodeId}"`);
    }
    const snapRef = sealed.sharedFolderSnapshots.find((s) => s.grantId === grantId);
    if (!snapRef) {
      throw new MultiNodeMergeError(
        'SNAPSHOT_UNAVAILABLE',
        `Node "${nodeId}" does not contain a sealed snapshot for grant "${grantId}"`,
      );
    }
    const extraDir = this.resolveExtraSnapshotDir?.(grantId, snapRef.snapshotId, sealed);
    if (extraDir) {
      copyDirectoryNonSymlinkSafe(extraDir, dstDir, { dirMode: 0o700, fileMode: 0o600 });
      return;
    }
    await this.timeMachine.materializeSnapshotToDraftDir(grantId, snapRef.snapshotId, dstDir);
  }

  /**
   * Authoritative active human decisions resolver (Stage 7.3 P0-2):
   * - When `HumanDecisionStore` is configured, its live query (`getActiveForBranch`) is the SOLE
   *   authoritative source for store-managed decisions — retracted/expired/superseded decisions are
   *   NEVER resurrected from historical `capturedDecisions`.
   * - `explicitInputDecisions` (caller-supplied inline decisions) are merged only if active and not
   *   superseded/retracted in `HumanDecisionStore`.
   */
  private gatherActiveDecisions(
    targetBranchId: string,
    taskId: string | undefined,
    explicitInputDecisions?: readonly (FieldMergeActiveDecision | HumanDecisionRecord)[],
  ): Array<FieldMergeActiveDecision | HumanDecisionRecord> {
    const now = this.now();
    const out: Array<FieldMergeActiveDecision | HumanDecisionRecord> = [];
    const seen = new Set<string>();

    if (this.humanDecisions) {
      const fromStore = this.humanDecisions.getActiveForBranch(targetBranchId, {
        taskId,
        verifiedOnly: true,
        includePermanent: true,
        now,
      });
      for (const d of fromStore) {
        if (!seen.has(d.decisionId)) {
          seen.add(d.decisionId);
          out.push(d);
        }
      }
    }
    for (const d of explicitInputDecisions ?? []) {
      if (!d || typeof d.decisionId !== 'string' || seen.has(d.decisionId)) continue;
      // Never resurrect a store-owned decision that is no longer active (e.g. retracted/expired/superseded)
      if (this.humanDecisions?.getDecision && this.humanDecisions.getDecision(d.decisionId)) {
        continue;
      }
      if (!isDecisionActiveVerified(d, now)) continue;
      seen.add(d.decisionId);
      out.push(d);
    }
    return out;
  }

  private getInlineDecisionsForRecord(
    rec: StoredMergeRecord,
  ): readonly (FieldMergeActiveDecision | HumanDecisionRecord)[] | undefined {
    if (rec.explicitInputDecisions !== undefined) {
      return rec.explicitInputDecisions;
    }
    // Legacy persisted plans created before Stage 7.3: when store exists, live store is sole authority!
    return this.humanDecisions ? undefined : rec.capturedDecisions;
  }

  /**
   * Plans a three-layer hybrid merge across `N >= 2` selected nodes guided by a human
   * natural-language directive. Never mutates the live target workspace.
   */
  async planMultiNodeMerge(input: PlanMultiNodeMergeInput): Promise<MultiNodeMergePlan> {
    const uniqueNodeIds = [
      ...new Set(input.selectedNodeIds.map((s) => s.trim()).filter((s) => s.length > 0)),
    ];
    if (uniqueNodeIds.length < 2) {
      throw new MultiNodeMergeError(
        'INVALID_INPUT',
        `planMultiNodeMerge requires at least 2 distinct selectedNodeIds (got ${uniqueNodeIds.length})`,
      );
    }

    const ts = this.now();
    const rawMergeId = input.mergeId ? sanitizeTrajectoryText(input.mergeId, 64) : '';
    const mergeId =
      rawMergeId && SAFE_MERGE_ID_RE.test(rawMergeId)
        ? rawMergeId
        : `mmerge_${ts.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

    // 1. Build MultiNodeSelectedRef[] with A/B/C... badges
    const selectedNodes: MultiNodeSelectedRef[] = [];
    for (let i = 0; i < uniqueNodeIds.length; i += 1) {
      const nodeId = uniqueNodeIds[i]!;
      const alias = aliasForIndex(i);
      const overrideMeta = input.selectedNodeMetadataOverrides?.[nodeId];
      const treeNode = this.processTree?.getNode(nodeId, { includeThumbnail: false }) ?? null;
      if (this.processTree && !treeNode && !input.snapshotDirOverrides?.[nodeId]) {
        throw new MultiNodeMergeError('NODE_NOT_FOUND', `Selected node "${nodeId}" not found`);
      }
      const branch = treeNode ? (this.processTree?.getBranch(treeNode.branchId) ?? null) : null;
      const harnessLabel =
        overrideMeta?.harnessLabel ??
        (treeNode?.agent ? treeNode.agent.label || treeNode.agent.harness : undefined) ??
        (branch?.assignedHarness
          ? branch.assignedHarness.label || branch.assignedHarness.harness
          : undefined);

      selectedNodes.push({
        alias,
        nodeId,
        branchId: overrideMeta?.branchId ?? treeNode?.branchId ?? `br_${alias.toLowerCase()}`,
        branchLabel:
          overrideMeta?.branchLabel ?? branch?.label ?? treeNode?.branchId ?? `分支 ${alias}`,
        nodeLabel: overrideMeta?.nodeLabel ?? treeNode?.label ?? `节点 ${alias}`,
        ...(overrideMeta?.premise ?? branch?.premise
          ? { premise: overrideMeta?.premise ?? branch?.premise }
          : {}),
        ...(harnessLabel ? { harnessLabel } : {}),
      });
    }

    // 2. Resolve targetGrantId, targetMountName, targetHostPath, targetBranchId, targetHeadNodeId
    const positions = this.processTree?.getPositions();
    const targetBranchId = input.targetBranchId ?? positions?.liveBranchId ?? 'br_main';
    const targetBranch = this.processTree?.getBranch(targetBranchId) ?? null;
    const targetHeadNodeId =
      input.targetHeadNodeId ??
      targetBranch?.headNodeId ??
      positions?.liveHeadNodeId ??
      selectedNodes[0]!.nodeId;

    let targetGrantId = input.targetGrantId?.trim() || '';
    if (!targetGrantId && this.processTree) {
      for (const ref of selectedNodes) {
        const sealed = this.resolveComparableSealedNode(ref.nodeId);
        if (sealed && sealed.sharedFolderSnapshots.length > 0) {
          targetGrantId = sealed.sharedFolderSnapshots[0]!.grantId;
          break;
        }
      }
    }
    if (!targetGrantId) {
      targetGrantId = 'grant_default';
    }

    const grant = this.resolveGrant?.(targetGrantId) ?? null;
    const targetMountName =
      input.targetMountName ??
      grant?.mountName ??
      this.resolveComparableSealedNode(selectedNodes[0]!.nodeId)?.sharedFolderSnapshots.find(
        (s) => s.grantId === targetGrantId,
      )?.mountName ??
      targetGrantId;

    const targetHostPath = path.resolve(input.targetHostPath ?? grant?.hostPath ?? '');
    if (!input.targetHostPath && !grant?.hostPath) {
      throw new MultiNodeMergeError(
        'INVALID_INPUT',
        `Cannot resolve targetHostPath for grant "${targetGrantId}"; pass targetHostPath or configure resolveGrant`,
      );
    }

    // 3. Determine LCA Base node & certainty mode (Stage 7.3 §2D: unique / ambiguous / disjoint)
    let baseNodeId: string | null;
    let baseResolutionMode: MergeBaseResolutionMode;
    if (input.baseNodeId !== undefined) {
      baseNodeId = input.baseNodeId;
      baseResolutionMode = baseNodeId ? 'unique_lca' : 'disjoint_side_by_side';
    } else if (this.processTree) {
      if (this.processTree.findLowestCommonAncestorDetailed) {
        const detailed = this.processTree.findLowestCommonAncestorDetailed(uniqueNodeIds, {
          sealedOnly: true,
        });
        baseNodeId = detailed.lca ? detailed.lca.nodeId : null;
        baseResolutionMode = detailed.mode;
      } else {
        const fallbackDetailed = resolveLowestCommonAncestorDetailedFallback(
          this.processTree,
          uniqueNodeIds,
        );
        if (fallbackDetailed.lca) {
          baseNodeId = fallbackDetailed.lca.nodeId;
          baseResolutionMode = fallbackDetailed.mode;
        } else if (this.processTree.findLowestCommonAncestor) {
          const lca = this.processTree.findLowestCommonAncestor(uniqueNodeIds, {
            sealedOnly: true,
          });
          baseNodeId = lca ? lca.nodeId : null;
          baseResolutionMode = lca ? 'unique_lca' : 'disjoint_side_by_side';
        } else {
          baseNodeId = null;
          baseResolutionMode = 'disjoint_side_by_side';
        }
      }
    } else {
      baseNodeId = input.snapshotDirOverrides?.base ? 'base_override' : null;
      baseResolutionMode = input.snapshotDirOverrides?.base
        ? 'unique_lca'
        : 'disjoint_side_by_side';
    }

    // 4. Freeze Base + all selected node snapshots into app-private persistent staging directory
    const mergeStagingDir = ensurePrivateUserDir(path.join(this.stagingDir, mergeId));
    const snapshotsRoot = ensurePrivateUserDir(path.join(mergeStagingDir, 'snapshots'));
    const stagedRoot = ensurePrivateUserDir(path.join(mergeStagingDir, 'staged'));

    const frozenSnapshotDirs: Record<string, string> = {};
    const frozenDirsByAlias: Record<string, string> = {};

    const baseFrozenDir = path.join(snapshotsRoot, 'base');
    removeStagingSubtreeSafe(baseFrozenDir);

    if (input.snapshotDirOverrides?.base) {
      await this.freezeNodeSnapshotToDir(null, targetGrantId, baseFrozenDir, input.snapshotDirOverrides.base);
    } else if (baseNodeId && baseNodeId !== 'base_override') {
      await this.freezeNodeSnapshotToDir(
        baseNodeId,
        targetGrantId,
        baseFrozenDir,
        input.snapshotDirOverrides?.[baseNodeId],
      );
    } else {
      // Disjoint root fallback: use first selected node as comparison baseline (baseNodeId stays null!)
      await this.freezeNodeSnapshotToDir(
        selectedNodes[0]!.nodeId,
        targetGrantId,
        baseFrozenDir,
        input.snapshotDirOverrides?.[selectedNodes[0]!.nodeId],
      );
    }
    frozenSnapshotDirs.base = baseFrozenDir;
    frozenDirsByAlias.base = baseFrozenDir;

    for (const ref of selectedNodes) {
      const nodeDir = path.join(snapshotsRoot, ref.alias);
      removeStagingSubtreeSafe(nodeDir);
      await this.freezeNodeSnapshotToDir(
        ref.nodeId,
        targetGrantId,
        nodeDir,
        input.snapshotDirOverrides?.[ref.nodeId],
      );
      frozenSnapshotDirs[ref.nodeId] = nodeDir;
      frozenDirsByAlias[ref.alias] = nodeDir;
    }

    // 5. Scan frozen snapshots & capture live target baseline digest
    const baseFiles = scanDirectoryFilesStrict(baseFrozenDir);
    const allRelativePathsSet = new Set<string>(baseFiles.keys());
    for (const ref of selectedNodes) {
      const nf = scanDirectoryFilesStrict(frozenSnapshotDirs[ref.nodeId]!);
      for (const rel of nf.keys()) allRelativePathsSet.add(rel);
    }
    const allRelativePaths = Array.from(allRelativePathsSet).sort();

    const liveTargetScan = scanDirectoryFilesStrict(targetHostPath);
    const baselineTargetDirDigest = computeDirectoryManifestDigest(liveTargetScan);
    const baselineTargetDigests: Record<string, FileDigestEntry> = {};
    for (const rel of allRelativePaths) {
      const liveInfo = liveTargetScan.get(rel);
      baselineTargetDigests[rel] = liveInfo
        ? { present: true, sha256: liveInfo.sha256, size: liveInfo.size }
        : { present: false };
    }

    // 6. Parse verbatim natural-language merge instruction
    const instruction = sanitizeTrajectoryText(input.instruction ?? '', 2000);
    const parsedRules = parseNaturalLanguageMergeDirective(
      instruction,
      selectedNodes,
      allRelativePaths,
    );

    const explicitInputDecisions = input.activeDecisions
      ? input.activeDecisions.map((d) => ({ ...d }))
      : [];
    const capturedDecisions = this.gatherActiveDecisions(
      targetBranchId,
      input.taskId,
      explicitInputDecisions,
    );
    const planActiveDecisionIds = extractActiveDecisionIds(capturedDecisions, ts);

    const plan: MultiNodeMergePlan = {
      version: 1,
      mergeId,
      ...(input.taskId ? { taskId: sanitizeTrajectoryText(input.taskId, 96) } : {}),
      planRevision: 1,
      mergeMode: input.mergeMode === 'agent_semantic' ? 'agent_semantic' : 'auto',
      targetGrantId,
      targetMountName,
      targetBranchId,
      targetHeadNodeId,
      baseNodeId: baseNodeId === 'base_override' ? null : baseNodeId,
      baseResolutionMode,
      selectedNodes,
      instruction,
      parsedRules,
      filePlans: [],
      decisionConflicts: [],
      layerCounts: {
        fileAssembly: 0,
        structuredDeterministic: 0,
        agentSemanticSlot: 0,
        conflicts: 0,
      },
      requiresAgentSlot: false,
      privateStagingDir: mergeStagingDir,
      status: 'planned',
      createdAt: ts,
      updatedAt: ts,
    };

    const record: StoredMergeRecord = {
      plan,
      targetHostPath,
      targetMountName,
      frozenSnapshotDirs,
      frozenDirsByAlias,
      baselineTargetDigests,
      baselineTargetDirDigest,
      capturedDecisions,
      explicitInputDecisions,
      planActiveDecisionIds,
      ...(input.spreadsheetMapping ? { spreadsheetMapping: input.spreadsheetMapping } : {}),
      explicitXlsxChoices: {},
      explicitJsonChoices: {},
      explicitMdChoices: {},
      explicitFileChoices: {},
      stagedCandidateFiles: {},
    };

    // 7. Run 3-layer classification & build Layer 1/2/3 file plans
    this.recomputeFilePlans(record, allRelativePaths, stagedRoot);

    // Capture non-written workspace dependency digests (Stage 7.3 P1-1) and mint initial approvalToken if Layer 1/2 ready
    const initialWriteSet = new Set(
      record.plan.filePlans
        .filter((f) => f.selected && f.action !== 'skip_unchanged')
        .map((f) => f.relativePath),
    );
    const initialDepDigests = computeWorkspaceDependencyDigestsFromScan(
      liveTargetScan,
      initialWriteSet,
    );
    record.verifiedDependencyDigests = initialDepDigests;
    record.plan.dependencyDigests = { ...initialDepDigests };
    if (record.plan.status === 'planned' && !record.plan.requiresAgentSlot) {
      record.plan.approvalToken = this.mintApprovalToken();
    }

    this.records.set(mergeId, record);
    if (!this.order.includes(mergeId)) {
      this.order.push(mergeId);
    }
    this.persistRegistry();

    return clonePlanForHost(record.plan);
  }

  /**
   * Core 3-layer classification & deterministic staging computation.
   * Re-invoked both during initial `planMultiNodeMerge` and after interactive `resolveConflictChoice`.
   */
  private recomputeFilePlans(
    record: StoredMergeRecord,
    allRelativePaths: readonly string[],
    stagedRoot: string,
  ): void {
    const { plan, frozenSnapshotDirs } = record;
    const ts = this.now();
    // Always query authoritative live human decisions (Stage 7.3 P0-2)
    const capturedDecisions = this.gatherActiveDecisions(
      plan.targetBranchId,
      plan.taskId,
      this.getInlineDecisionsForRecord(record),
    );
    record.capturedDecisions = capturedDecisions;
    record.planActiveDecisionIds = extractActiveDecisionIds(capturedDecisions, ts);
    const baseDir = frozenSnapshotDirs.base!;
    const baseFiles = scanDirectoryFilesStrict(baseDir);
    const nodeFilesById = new Map<string, Map<string, ScannedFileInfo>>();
    const aliasByNodeId = new Map<string, string>();

    for (const ref of plan.selectedNodes) {
      nodeFilesById.set(ref.nodeId, scanDirectoryFilesStrict(frozenSnapshotDirs[ref.nodeId]!));
      aliasByNodeId.set(ref.nodeId, ref.alias);
    }

    const previousSelectedByPath = new Map<string, boolean>();
    for (const fp of plan.filePlans) {
      previousSelectedByPath.set(fp.relativePath, fp.selected);
    }

    const filePlans: MultiNodeFilePlanItem[] = [];
    const allDecisionConflicts: FieldMergeDecisionConflict[] = [];
    const stagedCandidateFiles: Record<string, string> = {};

    // Global fallback preference (a rule with a target node, prefer intent, and NO file/field keywords)
    const globalPreferRules = plan.parsedRules.filter(
      (r) =>
        r.intent === 'prefer' &&
        Boolean(r.targetNodeId) &&
        r.fileKeywords.length === 0 &&
        r.fieldKeywords.length === 0,
    );
    const uniqueGlobalPreferNodeId =
      new Set(globalPreferRules.map((r) => r.targetNodeId!)).size === 1
        ? globalPreferRules[0]!.targetNodeId!
        : undefined;

    for (const relativePath of allRelativePaths) {
      const baseInfo = baseFiles.get(relativePath);
      const baseToken = baseInfo ? `F:${baseInfo.sha256}` : 'ABSENT';

      const changedByNodeIds: string[] = [];
      const tokenByNodeId = new Map<string, string>();
      for (const ref of plan.selectedNodes) {
        const nf = nodeFilesById.get(ref.nodeId)!.get(relativePath);
        const tok = nf ? `F:${nf.sha256}` : 'ABSENT';
        tokenByNodeId.set(ref.nodeId, tok);
        if (tok !== baseToken) {
          changedByNodeIds.push(ref.nodeId);
        }
      }

      const fileKind = getStructuredFileKind(relativePath);
      const explicitFileChoice = record.explicitFileChoices[relativePath];

      // Identify whole-file prefer/exclude directives for this file
      const wholeFilePreferNodes = new Set<string>();
      const wholeFileExcludeNodes = new Set<string>();
      for (const rule of plan.parsedRules) {
        if (!ruleAppliesAsWholeFileDirective(rule, relativePath)) continue;
        if (rule.intent === 'prefer') wholeFilePreferNodes.add(rule.targetNodeId!);
        if (rule.intent === 'exclude') wholeFileExcludeNodes.add(rule.targetNodeId!);
      }

      if (changedByNodeIds.length === 0 && !explicitFileChoice) {
        // Unchanged across all selected nodes relative to Base
        continue;
      }

      const selected = previousSelectedByPath.has(relativePath)
        ? previousSelectedByPath.get(relativePath)!
        : true;

      // Explicit Layer 3 Deep Semantic Fusion mode: route all changed files to isolated Harness merge slot
      if (plan.mergeMode === 'agent_semantic' && !explicitFileChoice) {
        const aliasesLabel = changedByNodeIds
          .map((id) => aliasByNodeId.get(id) ?? id)
          .join(' / ');
        const slotAlreadyVerified =
          plan.agentMergeSlot?.status === 'verified_ready' &&
          plan.agentMergeSlot.expectedRelativeFiles.includes(relativePath);
        filePlans.push({
          relativePath,
          layer: 'agent_semantic_slot',
          action: 'agent_semantic_merge',
          changedByNodeIds,
          reason: slotAlreadyVerified
            ? `隔离融合槽产出已通过宿主机独立核验，等待人工确认后原子写入主线`
            : `已启用 Agent 深度语义融合（涉及节点 ${aliasesLabel}）：将结合人类指令与跨文件一致性在隔离槽产出`,
          selected,
          conflictCount: slotAlreadyVerified ? 0 : 1,
        });
        continue;
      }

      // 0. Explicit interactive file-level human override (`resolveConflictChoice`)
      if (explicitFileChoice) {
        if (explicitFileChoice.keepBase) {
          filePlans.push({
            relativePath,
            layer: 'file_assembly',
            action: 'keep_base',
            changedByNodeIds,
            reason: '人工明确选择保留 Base 基线版本',
            selected,
            conflictCount: 0,
          });
          continue;
        }
        if (explicitFileChoice.chosenNodeId) {
          const nid = explicitFileChoice.chosenNodeId;
          const alias = aliasByNodeId.get(nid);
          const chosenFile = nodeFilesById.get(nid)?.get(relativePath);
          if (chosenFile) {
            allDecisionConflicts.push(
              ...detectFileDecisionConflicts(
                chosenFile.absPath,
                relativePath,
                capturedDecisions,
                ts,
                this.spreadsheetAdapter.parseWorkbook,
                record.spreadsheetMapping,
              ),
            );
          }
          filePlans.push({
            relativePath,
            layer: 'file_assembly',
            action: 'take_from_node',
            changedByNodeIds,
            chosenNodeId: nid,
            ...(alias ? { chosenAlias: alias } : {}),
            reason: `人工明确选择整文件采用节点 ${alias ?? nid}`,
            selected,
            conflictCount: 0,
          });
          continue;
        }
      }

      // 1. Explicit unique whole-file prefer directive (Layer 1 deterministic assembly even on complex files!)
      if (wholeFilePreferNodes.size === 1) {
        const winnerId = Array.from(wholeFilePreferNodes)[0]!;
        const winnerAlias = aliasByNodeId.get(winnerId);
        const winnerFile = nodeFilesById.get(winnerId)?.get(relativePath);
        if (winnerFile) {
          allDecisionConflicts.push(
            ...detectFileDecisionConflicts(
              winnerFile.absPath,
              relativePath,
              capturedDecisions,
              ts,
              this.spreadsheetAdapter.parseWorkbook,
              record.spreadsheetMapping,
            ),
          );
        }
        filePlans.push({
          relativePath,
          layer: 'file_assembly',
          action: 'take_from_node',
          changedByNodeIds,
          chosenNodeId: winnerId,
          ...(winnerAlias ? { chosenAlias: winnerAlias } : {}),
          reason: `按人类自然语言指令，整文件确定性采用节点 ${winnerAlias ?? winnerId}`,
          selected,
          conflictCount: 0,
        });
        continue;
      }

      // Filter out whole-file excluded nodes
      const effectiveChangers = changedByNodeIds.filter((id) => !wholeFileExcludeNodes.has(id));

      // All changing nodes were explicitly excluded -> keep Base
      if (effectiveChangers.length === 0) {
        filePlans.push({
          relativePath,
          layer: 'file_assembly',
          action: 'keep_base',
          changedByNodeIds,
          reason: '改动节点均被人类指令排除，保留基线版本',
          selected,
          conflictCount: 0,
        });
        continue;
      }

      // Determine whether any field-level directive actually alters a single-changer structured file
      // (e.g. excludes a field from that node, or prefers a different node on a field/section present in this file).
      const fieldRulesForFile =
        fileKind !== null
          ? plan.parsedRules.filter((r) => ruleAppliesAsFieldDirective(r, relativePath, fileKind))
          : [];
      const singleChangerDivertsToLayer2 = (() => {
        if (fileKind === null || fieldRulesForFile.length === 0 || effectiveChangers.length !== 1) {
          return false;
        }
        const soleChangerId = effectiveChangers[0]!;
        const winnerInfo = nodeFilesById.get(soleChangerId)?.get(relativePath);
        const sampleFileAbs = winnerInfo?.absPath ?? baseInfo?.absPath;
        for (const r of fieldRulesForFile) {
          if (r.intent === 'exclude' && r.targetNodeId === soleChangerId) {
            return true;
          }
          if (r.intent === 'prefer' && r.targetNodeId && r.targetNodeId !== soleChangerId) {
            if (ruleMatchesFileExplicitly(r, relativePath)) return true;
            if (fileKind === 'xlsx') return true;
            if (sampleFileAbs && (fileKind === 'json' || fileKind === 'markdown')) {
              try {
                const rawText = fs.readFileSync(sampleFileAbs, 'utf8').toLowerCase();
                const hit = r.fieldKeywords.some((kw) =>
                  expandFieldKeywordAliases(kw).some((a) => rawText.includes(a.toLowerCase())),
                );
                if (hit) return true;
              } catch {
                // ignore
              }
            }
          }
        }
        return false;
      })();

      // 2. Layer 1 · Single effective modifying node (without conflicting field-level overrides)
      //    OR multiple modifying nodes that converged on identical bytes
      const uniqueChangedTokens = new Set(effectiveChangers.map((id) => tokenByNodeId.get(id)!));
      if (
        (effectiveChangers.length === 1 || uniqueChangedTokens.size === 1) &&
        !singleChangerDivertsToLayer2 &&
        !record.explicitXlsxChoices[relativePath] &&
        !record.explicitJsonChoices[relativePath] &&
        !record.explicitMdChoices[relativePath]
      ) {
        const winnerId = effectiveChangers[0]!;
        const winnerAlias = aliasByNodeId.get(winnerId);
        const winnerFile = nodeFilesById.get(winnerId)?.get(relativePath);
        if (winnerFile) {
          allDecisionConflicts.push(
            ...detectFileDecisionConflicts(
              winnerFile.absPath,
              relativePath,
              capturedDecisions,
              ts,
              this.spreadsheetAdapter.parseWorkbook,
              record.spreadsheetMapping,
            ),
          );
        }
        filePlans.push({
          relativePath,
          layer: 'file_assembly',
          action: 'take_from_node',
          changedByNodeIds,
          chosenNodeId: winnerId,
          ...(winnerAlias ? { chosenAlias: winnerAlias } : {}),
          reason:
            effectiveChangers.length === 1
              ? `仅节点 ${winnerAlias ?? winnerId} 修改了该文件，可直接确定性组装`
              : `多个节点（${effectiveChangers.map((id) => aliasByNodeId.get(id) ?? id).join(' / ')}）做出了完全一致的修改，直接组装`,
          selected,
          conflictCount: 0,
        });
        continue;
      }

      // 3. Layer 2 · Structured Deterministic Multi-Node Merge (.xlsx / .json / .md / .txt)
      if (fileKind === 'xlsx') {
        const item = this.planLayer2XlsxFile({
          record,
          relativePath,
          baseInfo,
          nodeFilesById,
          changedByNodeIds,
          selected,
          stagedRoot,
          stagedCandidateFiles,
          allDecisionConflicts,
        });
        filePlans.push(item);
        continue;
      }

      if (fileKind === 'json') {
        const item = this.planLayer2JsonFile({
          record,
          relativePath,
          baseInfo,
          nodeFilesById,
          changedByNodeIds,
          selected,
          stagedRoot,
          stagedCandidateFiles,
          allDecisionConflicts,
        });
        filePlans.push(item);
        continue;
      }

      if (fileKind === 'markdown') {
        const item = this.planLayer2MarkdownFile({
          record,
          relativePath,
          baseInfo,
          nodeFilesById,
          changedByNodeIds,
          selected,
          stagedRoot,
          stagedCandidateFiles,
          allDecisionConflicts,
        });
        filePlans.push(item);
        continue;
      }

      // 4. If a unique global fallback node preference exists AND user didn't conflict on whole-file prefer
      if (
        wholeFilePreferNodes.size === 0 &&
        uniqueGlobalPreferNodeId &&
        effectiveChangers.includes(uniqueGlobalPreferNodeId) &&
        !plan.instruction.match(/融合|合并|结合|combine|blend|merge\s+both/i)
      ) {
        const winnerAlias = aliasByNodeId.get(uniqueGlobalPreferNodeId);
        filePlans.push({
          relativePath,
          layer: 'file_assembly',
          action: 'take_from_node',
          changedByNodeIds,
          chosenNodeId: uniqueGlobalPreferNodeId,
          ...(winnerAlias ? { chosenAlias: winnerAlias } : {}),
          reason: `按全局指令优先采用节点 ${winnerAlias ?? uniqueGlobalPreferNodeId}`,
          selected,
          conflictCount: 0,
        });
        continue;
      }

      // 5. Layer 3 · Complex / Unstructured Multi-Node Conflict -> Agent Semantic Merge Slot
      const aliasesLabel = effectiveChangers
        .map((id) => aliasByNodeId.get(id) ?? id)
        .join(' / ');
      const slotAlreadyVerified =
        plan.agentMergeSlot?.status === 'verified_ready' &&
        plan.agentMergeSlot.expectedRelativeFiles.includes(relativePath);
      filePlans.push({
        relativePath,
        layer: 'agent_semantic_slot',
        action: 'agent_semantic_merge',
        changedByNodeIds,
        reason: `多个节点（${aliasesLabel}）同时修改了复杂文件 "${relativePath}"，需通过隔离合入槽由 Harness 结合人类指令语义合入并经宿主机独立核验`,
        selected,
        conflictCount: slotAlreadyVerified ? 0 : 1,
      });
    }

    record.stagedCandidateFiles = stagedCandidateFiles;
    plan.filePlans = filePlans;
    plan.decisionConflicts = deduplicateDecisionConflicts(allDecisionConflicts);
    this.recomputePlanSummaryStatus(plan);
    plan.updatedAt = ts;
  }

  private planLayer2XlsxFile(ctx: {
    record: StoredMergeRecord;
    relativePath: string;
    baseInfo: ScannedFileInfo | undefined;
    nodeFilesById: ReadonlyMap<string, Map<string, ScannedFileInfo>>;
    changedByNodeIds: string[];
    selected: boolean;
    stagedRoot: string;
    stagedCandidateFiles: Record<string, string>;
    allDecisionConflicts: FieldMergeDecisionConflict[];
  }): MultiNodeFilePlanItem {
    const { record, relativePath, baseInfo, nodeFilesById, changedByNodeIds, selected, stagedRoot } =
      ctx;
    const { plan, capturedDecisions } = record;
    const ts = this.now();

    const nodeFiles: Array<{ nodeId: string; alias: string; filePath: string }> = [];
    let anyDeleted = false;
    for (const ref of plan.selectedNodes) {
      const info = nodeFilesById.get(ref.nodeId)!.get(relativePath);
      if (info) {
        nodeFiles.push({ nodeId: ref.nodeId, alias: ref.alias, filePath: info.absPath });
      } else if (baseInfo) {
        anyDeleted = true;
      }
    }

    if (anyDeleted || nodeFiles.length === 0) {
      return {
        relativePath,
        layer: 'agent_semantic_slot',
        action: 'agent_semantic_merge',
        changedByNodeIds,
        reason: `表格 "${relativePath}" 在部分节点中被删除而在另一些节点中被修改，升级至 Layer 3 语义合入槽待审`,
        selected,
        conflictCount: 1,
      };
    }

    const { preferredByKey, excludedNodesByKey } = buildFieldRuleMaps(
      plan.parsedRules,
      relativePath,
      'xlsx',
    );
    const savedChoices = { ...(record.explicitXlsxChoices[relativePath] ?? {}) };

    // First pass: extract diffs with natural-language prefer directives
    let diff = this.structuredDiffHelpers.extractXlsxMultiNodeCellDiffs({
      baseFilePath: baseInfo?.absPath ?? null,
      nodeFiles,
      mapping: record.spreadsheetMapping,
      preferredNodeByField: preferredByKey,
      explicitChoices: savedChoices,
      parseWorkbook: this.spreadsheetAdapter.parseWorkbook,
    });

    if (diff.status === 'needs_identification') {
      // Fail-closed on hazardous workbook (formulas / hidden sheets / duplicate IDs / comments / external links)
      return {
        relativePath,
        layer: 'agent_semantic_slot',
        action: 'agent_semantic_merge',
        changedByNodeIds,
        reason: `表格 "${relativePath}" 触发工作簿安全门禁（${diff.reasons.join(', ')}），拒绝自动覆写并转入 Layer 3 隔离槽人工/语义审阅`,
        selected,
        conflictCount: 1,
      };
    }

    // Apply natural-language `exclude` field rules (without clobbering explicit user choices)
    if (excludedNodesByKey.size > 0) {
      const excludeDerivedChoices: Record<string, XlsxCellResolutionChoice> = { ...savedChoices };
      let derivedAny = false;
      for (const cell of diff.changedCells) {
        if (excludeDerivedChoices[cell.cellKey]) continue;
        const excludedForCell = collectExcludedNodesForFieldKeys(
          [cell.field, cell.headerLabel, cell.cellKey],
          excludedNodesByKey,
        );
        if (excludedForCell.size === 0) continue;

        const surviving = cell.changedByNodeIds.filter((id) => !excludedForCell.has(id));
        if (surviving.length === 0) {
          excludeDerivedChoices[cell.cellKey] = { customValue: cell.baseValue };
          derivedAny = true;
        } else {
          const survivingValues = new Set(surviving.map((id) => cell.nodeValues[id] ?? ''));
          if (survivingValues.size === 1) {
            excludeDerivedChoices[cell.cellKey] = { nodeId: surviving[0]! };
            derivedAny = true;
          }
        }
      }
      if (derivedAny) {
        const refreshed = this.structuredDiffHelpers.extractXlsxMultiNodeCellDiffs({
          baseFilePath: baseInfo?.absPath ?? null,
          nodeFiles,
          mapping: record.spreadsheetMapping,
          preferredNodeByField: preferredByKey,
          explicitChoices: excludeDerivedChoices,
          parseWorkbook: this.spreadsheetAdapter.parseWorkbook,
        });
        if (refreshed.status === 'ok') {
          diff = refreshed;
        }
      }
    }

    return this.finalizeLayer2XlsxItem(
      record,
      diff,
      relativePath,
      changedByNodeIds,
      selected,
      stagedRoot,
      ctx.stagedCandidateFiles,
      ctx.allDecisionConflicts,
      capturedDecisions,
      ts,
    );
  }

  private finalizeLayer2XlsxItem(
    record: StoredMergeRecord,
    diff: XlsxMultiNodeDiffOk,
    relativePath: string,
    changedByNodeIds: string[],
    selected: boolean,
    stagedRoot: string,
    stagedCandidateFiles: Record<string, string>,
    allDecisionConflicts: FieldMergeDecisionConflict[],
    capturedDecisions: readonly (FieldMergeActiveDecision | HumanDecisionRecord)[],
    ts: number,
  ): MultiNodeFilePlanItem {
    if (diff.conflictCount === 0) {
      const stagedPath = ensureSafeParentDirsInsideRoot(stagedRoot, relativePath, 0o700);
      const applied = this.structuredDiffHelpers.applyXlsxMultiNodeCellMerge({
        diff,
        outputFilePath: stagedPath,
        outputMapping: record.spreadsheetMapping,
      });
      if (applied.status === 'ok') {
        if (typeof process.getuid === 'function') {
          try {
            fs.chmodSync(stagedPath, 0o600);
          } catch {}
        }
        stagedCandidateFiles[relativePath] = stagedPath;
        allDecisionConflicts.push(
          ...detectXlsxDecisionConflicts(
            stagedPath,
            capturedDecisions,
            ts,
            this.spreadsheetAdapter.parseWorkbook,
            record.spreadsheetMapping,
          ),
        );
      }
    } else {
      // Even while holding conflicts, check non-conflicting prospective cells against active human decisions
      for (const cell of diff.changedCells) {
        for (const raw of capturedDecisions) {
          const dec = parseActiveDecisionForAudit(raw, ts);
          if (
            dec &&
            dec.visitId === cell.visitId &&
            dec.companyId === cell.companyId &&
            dec.field === cell.field
          ) {
            const prospective = cell.chosenValue ?? cell.nodeValues[cell.changedByNodeIds[0]!] ?? '';
            if (prospective !== dec.decisionValue) {
              allDecisionConflicts.push({
                decisionId: dec.decisionId,
                summary: dec.summary,
                visitId: dec.visitId,
                companyId: dec.companyId,
                field: dec.field,
                decisionValue: dec.decisionValue,
                incomingValue: prospective,
                message: `与已确认人类决定冲突（${dec.summary}）：对象 ${dec.visitId}/${dec.companyId} 的字段 ${dec.field} 决定为 "${dec.decisionValue}"，候选值为 "${prospective}"。`,
              });
            }
          }
        }
      }
    }

    return {
      relativePath,
      layer: 'structured_deterministic',
      action: diff.conflictCount > 0 ? 'hold_conflict' : 'structured_merge',
      changedByNodeIds,
      reason:
        diff.conflictCount > 0
          ? `表格 "${relativePath}" 有 ${diff.changedCells.length} 个改动单元格，其中 ${diff.conflictCount} 项存在多节点冲突，留在私有比较区待人工选择`
          : `表格 "${relativePath}" 按 (visitId, companyId) + 列名完成 ${diff.changedCells.length} 项单元格确定性合并，未选字段原样保留`,
      selected,
      xlsxCellPlans: diff.fieldMergePlans,
      structuredSectionPlans: diff.structuredItems,
      conflictCount: diff.conflictCount,
    };
  }

  private planLayer2JsonFile(ctx: {
    record: StoredMergeRecord;
    relativePath: string;
    baseInfo: ScannedFileInfo | undefined;
    nodeFilesById: ReadonlyMap<string, Map<string, ScannedFileInfo>>;
    changedByNodeIds: string[];
    selected: boolean;
    stagedRoot: string;
    stagedCandidateFiles: Record<string, string>;
    allDecisionConflicts: FieldMergeDecisionConflict[];
  }): MultiNodeFilePlanItem {
    const { record, relativePath, baseInfo, nodeFilesById, changedByNodeIds, selected, stagedRoot } =
      ctx;
    const { plan, capturedDecisions } = record;
    const ts = this.now();

    const baseText = baseInfo ? fs.readFileSync(baseInfo.absPath, 'utf8') : null;
    const nodeTexts = plan.selectedNodes.map((ref) => {
      const info = nodeFilesById.get(ref.nodeId)!.get(relativePath);
      return {
        nodeId: ref.nodeId,
        alias: ref.alias,
        text: info ? fs.readFileSync(info.absPath, 'utf8') : '',
      };
    });

    const { preferredByKey, excludedNodesByKey } = buildFieldRuleMaps(
      plan.parsedRules,
      relativePath,
      'json',
    );
    const savedChoices = { ...(record.explicitJsonChoices[relativePath] ?? {}) };

    let jsonPlan = this.structuredDiffHelpers.planJsonKeyMultiMerge({
      baseText,
      nodeTexts,
      preferredNodeByKey: preferredByKey,
      explicitChoices: savedChoices,
    });

    if (jsonPlan.status === 'invalid_json') {
      return {
        relativePath,
        layer: 'agent_semantic_slot',
        action: 'agent_semantic_merge',
        changedByNodeIds,
        reason: `JSON "${relativePath}" 无法确定性解析（${jsonPlan.details.join('; ')}），升级至 Layer 3 语义合入槽`,
        selected,
        conflictCount: 1,
      };
    }

    if (excludedNodesByKey.size > 0) {
      const derivedChoices: Record<string, JsonResolutionChoice> = { ...savedChoices };
      let derivedAny = false;
      for (const entry of jsonPlan.entries) {
        if (entry.changedByNodeIds.length === 0 || derivedChoices[entry.keyPath]) continue;
        const excluded = collectExcludedNodesForFieldKeys(
          [entry.keyPath, ...entry.segments],
          excludedNodesByKey,
        );
        if (excluded.size === 0) continue;

        const surviving = entry.changedByNodeIds.filter((id) => !excluded.has(id));
        if (surviving.length === 0) {
          derivedChoices[entry.keyPath] = entry.basePresent
            ? { customJsonValue: entry.baseRawValue }
            : { deleteKey: true };
          derivedAny = true;
        } else {
          const uniqueTokens = new Set(
            surviving.map((id) =>
              entry.nodePresent[id] ? `V:${entry.nodeSerialized[id]}` : 'MISSING',
            ),
          );
          if (uniqueTokens.size === 1) {
            derivedChoices[entry.keyPath] = { nodeId: surviving[0]! };
            derivedAny = true;
          }
        }
      }
      if (derivedAny) {
        const refreshed = this.structuredDiffHelpers.planJsonKeyMultiMerge({
          baseText,
          nodeTexts,
          preferredNodeByKey: preferredByKey,
          explicitChoices: derivedChoices,
        });
        if (refreshed.status === 'ok') {
          jsonPlan = refreshed;
        }
      }
    }

    return this.finalizeLayer2JsonItem(
      jsonPlan,
      relativePath,
      changedByNodeIds,
      selected,
      stagedRoot,
      ctx.stagedCandidateFiles,
      ctx.allDecisionConflicts,
      capturedDecisions,
      ts,
    );
  }

  private finalizeLayer2JsonItem(
    jsonPlan: JsonKeyMultiMergePlanOk,
    relativePath: string,
    changedByNodeIds: string[],
    selected: boolean,
    stagedRoot: string,
    stagedCandidateFiles: Record<string, string>,
    allDecisionConflicts: FieldMergeDecisionConflict[],
    capturedDecisions: readonly (FieldMergeActiveDecision | HumanDecisionRecord)[],
    ts: number,
  ): MultiNodeFilePlanItem {
    if (jsonPlan.conflictCount === 0) {
      const applied = this.structuredDiffHelpers.applyJsonKeyMultiMerge(jsonPlan);
      if (applied.status === 'ok') {
        const stagedPath = ensureSafeParentDirsInsideRoot(stagedRoot, relativePath, 0o700);
        writeFileAtomicSync(stagedPath, Buffer.from(applied.mergedText, 'utf8'), {
          mode: 0o600,
          privateDirCheck: false,
        });
        stagedCandidateFiles[relativePath] = stagedPath;
        allDecisionConflicts.push(
          ...detectFileDecisionConflicts(
            stagedPath,
            relativePath,
            capturedDecisions,
            ts,
            this.spreadsheetAdapter.parseWorkbook,
          ),
        );
      }
    }

    return {
      relativePath,
      layer: 'structured_deterministic',
      action: jsonPlan.conflictCount > 0 ? 'hold_conflict' : 'structured_merge',
      changedByNodeIds,
      reason:
        jsonPlan.conflictCount > 0
          ? `JSON "${relativePath}" 有 ${jsonPlan.changedKeys.length} 个改动键，其中 ${jsonPlan.conflictCount} 项冲突待人工选择`
          : `JSON "${relativePath}" 按路径键完成 ${jsonPlan.changedKeys.length} 项确定性三方合并`,
      selected,
      structuredSectionPlans: jsonPlan.items,
      conflictCount: jsonPlan.conflictCount,
    };
  }

  private planLayer2MarkdownFile(ctx: {
    record: StoredMergeRecord;
    relativePath: string;
    baseInfo: ScannedFileInfo | undefined;
    nodeFilesById: ReadonlyMap<string, Map<string, ScannedFileInfo>>;
    changedByNodeIds: string[];
    selected: boolean;
    stagedRoot: string;
    stagedCandidateFiles: Record<string, string>;
    allDecisionConflicts: FieldMergeDecisionConflict[];
  }): MultiNodeFilePlanItem {
    const { record, relativePath, baseInfo, nodeFilesById, changedByNodeIds, selected, stagedRoot } =
      ctx;
    const { plan, capturedDecisions } = record;
    const ts = this.now();

    const baseText = baseInfo ? fs.readFileSync(baseInfo.absPath, 'utf8') : '';
    const nodeTexts = plan.selectedNodes.map((ref) => {
      const info = nodeFilesById.get(ref.nodeId)!.get(relativePath);
      return {
        nodeId: ref.nodeId,
        alias: ref.alias,
        text: info ? fs.readFileSync(info.absPath, 'utf8') : '',
      };
    });

    const { preferredByKey, excludedNodesByKey } = buildFieldRuleMaps(
      plan.parsedRules,
      relativePath,
      'markdown',
    );
    const savedChoices = { ...(record.explicitMdChoices[relativePath] ?? {}) };

    let mdPlan: MarkdownSectionMultiMergePlan =
      this.structuredDiffHelpers.planMarkdownSectionMultiMerge({
        baseText,
        nodeTexts,
        preferredNodeByHeading: preferredByKey,
        explicitChoices: savedChoices,
      });

    if (excludedNodesByKey.size > 0) {
      const derivedChoices: Record<string, MarkdownResolutionChoice> = { ...savedChoices };
      let derivedAny = false;
      for (const sec of mdPlan.sections) {
        if (sec.changedByNodeIds.length === 0 || derivedChoices[sec.sectionKey]) continue;
        const excluded = collectExcludedNodesForFieldKeys(
          [sec.sectionKey, sec.headingTitle],
          excludedNodesByKey,
        );
        if (excluded.size === 0) continue;

        const surviving = sec.changedByNodeIds.filter((id) => !excluded.has(id));
        if (surviving.length === 0) {
          derivedChoices[sec.sectionKey] = sec.basePresent
            ? { customText: sec.baseRawBlock }
            : { deleteSection: true };
          derivedAny = true;
        } else {
          const uniqueTokens = new Set(
            surviving.map((id) =>
              sec.nodePresent[id] ? `P:${sec.nodeNormalized[id]}` : 'MISSING',
            ),
          );
          if (uniqueTokens.size === 1) {
            derivedChoices[sec.sectionKey] = { nodeId: surviving[0]! };
            derivedAny = true;
          }
        }
      }
      if (derivedAny) {
        mdPlan = this.structuredDiffHelpers.planMarkdownSectionMultiMerge({
          baseText,
          nodeTexts,
          preferredNodeByHeading: preferredByKey,
          explicitChoices: derivedChoices,
        });
      }
    }

    if (mdPlan.conflictCount === 0) {
      const applied = this.structuredDiffHelpers.applyMarkdownSectionMultiMerge(mdPlan);
      if (applied.status === 'ok') {
        const stagedPath = ensureSafeParentDirsInsideRoot(stagedRoot, relativePath, 0o700);
        writeFileAtomicSync(stagedPath, Buffer.from(applied.mergedText, 'utf8'), {
          mode: 0o600,
          privateDirCheck: false,
        });
        ctx.stagedCandidateFiles[relativePath] = stagedPath;
        ctx.allDecisionConflicts.push(
          ...detectFileDecisionConflicts(
            stagedPath,
            relativePath,
            capturedDecisions,
            ts,
            this.spreadsheetAdapter.parseWorkbook,
          ),
        );
      }
    }

    return {
      relativePath,
      layer: 'structured_deterministic',
      action: mdPlan.conflictCount > 0 ? 'hold_conflict' : 'structured_merge',
      changedByNodeIds,
      reason:
        mdPlan.conflictCount > 0
          ? `文档 "${relativePath}" 有 ${mdPlan.changedHeadings.length} 个改动章节，其中 ${mdPlan.conflictCount} 节冲突待人工选择`
          : `文档 "${relativePath}" 按标题章节块完成 ${mdPlan.changedHeadings.length} 节确定性三方合并，未改章节无损保留`,
      selected,
      structuredSectionPlans: mdPlan.items,
      conflictCount: mdPlan.conflictCount,
    };
  }

  private recomputePlanSummaryStatus(plan: MultiNodeMergePlan): void {
    let fileAssembly = 0;
    let structuredDeterministic = 0;
    let agentSemanticSlot = 0;
    let layer2Conflicts = 0;
    let totalConflicts = 0;

    for (const item of plan.filePlans) {
      if (!item.selected) continue;
      if (item.layer === 'file_assembly') {
        fileAssembly += 1;
      } else if (item.layer === 'structured_deterministic') {
        structuredDeterministic += 1;
        layer2Conflicts += item.conflictCount;
      } else if (item.layer === 'agent_semantic_slot') {
        agentSemanticSlot += 1;
      }
      totalConflicts += item.conflictCount;
    }

    plan.layerCounts = {
      fileAssembly,
      structuredDeterministic,
      agentSemanticSlot,
      conflicts: totalConflicts,
    };
    plan.requiresAgentSlot = agentSemanticSlot > 0;

    if (plan.status === 'committed' || plan.status === 'cancelled') {
      return;
    }

    if (layer2Conflicts > 0) {
      plan.status = 'conflict_hold';
    } else if (plan.requiresAgentSlot) {
      if (plan.agentMergeSlot?.status === 'verified_ready') {
        plan.status = 'agent_submitted_ready';
      } else {
        plan.status = 'awaiting_agent_output';
      }
    } else {
      plan.status = 'planned';
    }
  }

  // -------------------------------------------------------------------------
  // Interactive Plan Adjustments: toggleFileSelection / resolveConflictChoice / cancelMerge
  // -------------------------------------------------------------------------

  toggleFileSelection(
    mergeId: string,
    relativePath: string,
    selected?: boolean,
  ): MultiNodeMergePlan {
    const rec = this.requireMutableRecord(mergeId);
    const normalized = normalizeSafeRelativePath(relativePath) ?? relativePath;
    const item = rec.plan.filePlans.find((f) => f.relativePath === normalized);
    if (!item) {
      throw new MultiNodeMergeError(
        'INVALID_INPUT',
        `File "${relativePath}" not found in merge plan "${mergeId}"`,
      );
    }
    item.selected = selected !== undefined ? Boolean(selected) : !item.selected;

    // Stage 7.3 P0-1: Any selection mutation invalidates old approvalToken & increments planRevision.
    // If a Layer 3 file is newly selected without a matching frozen candidate entry, downgrade slot verification.
    const needsFreshLayer3Verify =
      item.layer === 'agent_semantic_slot' &&
      item.selected &&
      !rec.frozenCandidateBundle?.files[normalized];
    this.invalidatePlanApproval(rec, {
      clearFrozenCandidate: needsFreshLayer3Verify,
      downgradeSlotStatus: needsFreshLayer3Verify,
    });
    this.recomputePlanSummaryStatus(rec.plan);

    // Refresh dependency digests for updated write set and mint a fresh distinct token if ready
    try {
      const liveScan = scanDirectoryFilesStrict(rec.targetHostPath);
      const writeSet = new Set(
        rec.plan.filePlans
          .filter((f) => f.selected && f.action !== 'skip_unchanged')
          .map((f) => f.relativePath),
      );
      const depDigests = computeWorkspaceDependencyDigestsFromScan(liveScan, writeSet);
      rec.verifiedDependencyDigests = depDigests;
      rec.plan.dependencyDigests = { ...depDigests };
      if (rec.frozenCandidateBundle) {
        rec.frozenCandidateBundle.verifiedDependencyDigests = { ...depDigests };
      }
      if (rec.plan.agentMergeSlot?.verifiedDependencyDigests) {
        rec.plan.agentMergeSlot.verifiedDependencyDigests = { ...depDigests };
      }
    } catch {
      // keep prior dependency digests if target scan unavailable
    }

    if (
      (rec.plan.status === 'planned' && !rec.plan.requiresAgentSlot) ||
      (rec.plan.status === 'agent_submitted_ready' &&
        rec.plan.agentMergeSlot?.status === 'verified_ready' &&
        Boolean(rec.frozenCandidateBundle))
    ) {
      const freshToken = this.mintApprovalToken();
      rec.plan.approvalToken = freshToken;
      if (rec.plan.agentMergeSlot) {
        rec.plan.agentMergeSlot.approvalToken = freshToken;
      }
      if (rec.frozenCandidateBundle) {
        rec.frozenCandidateBundle.approvalToken = freshToken;
      }
    }

    rec.plan.updatedAt = this.now();
    this.persistRegistry();
    return clonePlanForHost(rec.plan);
  }

  resolveConflictChoice(
    mergeId: string,
    resolution: MultiNodeConflictResolutionInput,
  ): MultiNodeMergePlan {
    const rec = this.requireMutableRecord(mergeId);
    const normalized = normalizeSafeRelativePath(resolution.relativePath) ?? resolution.relativePath;
    const item = rec.plan.filePlans.find((f) => f.relativePath === normalized);
    if (!item) {
      throw new MultiNodeMergeError(
        'INVALID_INPUT',
        `File "${resolution.relativePath}" not found in merge plan "${mergeId}"`,
      );
    }

    // Resolve alias (`A`/`B`/`C`) to canonical `nodeId`
    let resolvedNodeId: string | undefined;
    if (resolution.chosenNodeId) {
      const ref = rec.plan.selectedNodes.find(
        (n) =>
          n.nodeId === resolution.chosenNodeId ||
          n.alias.toUpperCase() === resolution.chosenNodeId!.trim().toUpperCase(),
      );
      if (!ref) {
        throw new MultiNodeMergeError(
          'NODE_NOT_FOUND',
          `Conflict choice node "${resolution.chosenNodeId}" is not in selectedNodes`,
        );
      }
      resolvedNodeId = ref.nodeId;
    }

    const fileKind = getStructuredFileKind(normalized);
    const hasSectionSpec = Boolean(
      resolution.sectionKey || (resolution.visitId && resolution.companyId && resolution.field),
    );

    if (!hasSectionSpec) {
      // Whole-file override
      rec.explicitFileChoices[normalized] = {
        ...(resolvedNodeId ? { chosenNodeId: resolvedNodeId } : {}),
        ...(resolution.keepBase ? { keepBase: true } : {}),
      };
    } else if (fileKind === 'xlsx') {
      const cellKey = this.normalizeXlsxResolutionKey(resolution);
      const existingMap = rec.explicitXlsxChoices[normalized] ?? {};
      if (resolution.keepBase) {
        const cellItem = item.structuredSectionPlans?.find((s) => s.sectionKey === cellKey);
        existingMap[cellKey] = { customValue: cellItem?.baseValue ?? '' };
      } else if (resolution.customValue !== undefined) {
        existingMap[cellKey] = { customValue: resolution.customValue };
      } else if (resolvedNodeId) {
        existingMap[cellKey] = { nodeId: resolvedNodeId };
      } else {
        throw new MultiNodeMergeError(
          'INVALID_INPUT',
          'XLSX conflict resolution requires chosenNodeId, customValue, or keepBase',
        );
      }
      rec.explicitXlsxChoices[normalized] = existingMap;
    } else if (fileKind === 'json') {
      const keyPath = resolution.sectionKey!;
      const existingMap = rec.explicitJsonChoices[normalized] ?? {};
      if (resolution.deleteItem) {
        existingMap[keyPath] = { deleteKey: true };
      } else if (resolution.keepBase) {
        const sec = item.structuredSectionPlans?.find((s) => s.sectionKey === keyPath);
        if (!sec || sec.baseValue === '') {
          existingMap[keyPath] = { deleteKey: true };
        } else {
          try {
            existingMap[keyPath] = { customJsonValue: JSON.parse(sec.baseValue) };
          } catch {
            existingMap[keyPath] = { customJsonValue: sec.baseValue };
          }
        }
      } else if (resolution.customValue !== undefined) {
        try {
          existingMap[keyPath] = { customJsonValue: JSON.parse(resolution.customValue) };
        } catch {
          existingMap[keyPath] = { customJsonValue: resolution.customValue };
        }
      } else if (resolvedNodeId) {
        existingMap[keyPath] = { nodeId: resolvedNodeId };
      }
      rec.explicitJsonChoices[normalized] = existingMap;
    } else if (fileKind === 'markdown') {
      const secKey = resolution.sectionKey!;
      const existingMap = rec.explicitMdChoices[normalized] ?? {};
      if (resolution.deleteItem) {
        existingMap[secKey] = { deleteSection: true };
      } else if (resolution.keepBase) {
        const sec = item.structuredSectionPlans?.find((s) => s.sectionKey === secKey);
        existingMap[secKey] = sec && sec.baseValue !== '' ? { customText: sec.baseValue } : { deleteSection: true };
      } else if (resolution.customValue !== undefined) {
        existingMap[secKey] = { customText: resolution.customValue };
      } else if (resolvedNodeId) {
        existingMap[secKey] = { nodeId: resolvedNodeId };
      }
      rec.explicitMdChoices[normalized] = existingMap;
    } else {
      rec.explicitFileChoices[normalized] = {
        ...(resolvedNodeId ? { chosenNodeId: resolvedNodeId } : {}),
        ...(resolution.keepBase ? { keepBase: true } : {}),
      };
    }

    // Stage 7.3 P0-1: Invalidate old approvalToken & bump planRevision on every conflict choice mutation
    const resolvedLayer3Item = item.layer === 'agent_semantic_slot';
    this.invalidatePlanApproval(rec, {
      clearFrozenCandidate: resolvedLayer3Item,
      downgradeSlotStatus: resolvedLayer3Item,
    });

    const allPaths = Array.from(
      new Set([
        ...Object.keys(rec.baselineTargetDigests),
        ...rec.plan.filePlans.map((f) => f.relativePath),
      ]),
    ).sort();
    const stagedRoot = ensurePrivateUserDir(
      path.join(rec.plan.privateStagingDir ?? path.join(this.stagingDir, mergeId), 'staged'),
    );
    this.recomputeFilePlans(rec, allPaths, stagedRoot);

    if (
      (rec.plan.status === 'planned' && !rec.plan.requiresAgentSlot) ||
      (rec.plan.status === 'agent_submitted_ready' &&
        rec.plan.agentMergeSlot?.status === 'verified_ready' &&
        Boolean(rec.frozenCandidateBundle))
    ) {
      const freshToken = this.mintApprovalToken();
      rec.plan.approvalToken = freshToken;
      if (rec.plan.agentMergeSlot) {
        rec.plan.agentMergeSlot.approvalToken = freshToken;
      }
      if (rec.frozenCandidateBundle) {
        rec.frozenCandidateBundle.approvalToken = freshToken;
      }
    }

    this.persistRegistry();
    return clonePlanForHost(rec.plan);
  }

  private normalizeXlsxResolutionKey(resolution: MultiNodeConflictResolutionInput): string {
    if (resolution.visitId && resolution.companyId && resolution.field) {
      return makeXlsxCellKey(resolution.visitId, resolution.companyId, resolution.field);
    }
    const raw = (resolution.sectionKey ?? '').trim();
    if (raw.includes('::')) return raw;
    const singleColon = raw.split(':');
    if (singleColon.length === 3) {
      return makeXlsxCellKey(singleColon[0]!, singleColon[1]!, singleColon[2]!);
    }
    throw new MultiNodeMergeError(
      'INVALID_INPUT',
      `Invalid XLSX cell key "${raw}"; expected visitId::companyId::field or explicit { visitId, companyId, field }`,
    );
  }

  cancelMerge(mergeId: string, reason?: string): MultiNodeMergePlan {
    const rec = this.records.get(mergeId);
    if (!rec) {
      throw new MultiNodeMergeError('PLAN_NOT_FOUND', `Merge plan "${mergeId}" not found`);
    }
    if (rec.plan.status === 'committed') {
      throw new MultiNodeMergeError(
        'INVALID_STATE',
        `Cannot cancel already committed merge plan "${mergeId}"`,
      );
    }

    this.releaseAgentMergeSlotResources(rec, 'cancelled');
    delete rec.plan.approvalToken;
    delete rec.frozenCandidateBundle;
    rec.plan.status = 'cancelled';
    if (rec.plan.agentMergeSlot) {
      delete rec.plan.agentMergeSlot.approvalToken;
      rec.plan.agentMergeSlot.status = 'cancelled';
      if (reason) {
        rec.plan.agentMergeSlot.verificationSummary = sanitizeTrajectoryText(reason, 400);
      }
      rec.plan.agentMergeSlot.updatedAt = this.now();
    }
    rec.plan.updatedAt = this.now();
    this.persistRegistry();
    return clonePlanForHost(rec.plan);
  }

  // -------------------------------------------------------------------------
  // 3. Layer 3 · Isolated Agent Semantic Merge Staging Slot
  // -------------------------------------------------------------------------

  /**
   * Upgrades an existing Layer 1/2 merge plan to explicit Layer 3 Agent Semantic Fusion mode
   * (`mergeMode = 'agent_semantic'`) and immediately opens its isolated merge staging slot.
   */
  promoteToAgentSemanticSlot(
    mergeId: string,
    opts?: { instruction?: string },
  ): { plan: MultiNodeMergePlan; slot: AgentMergeStagingSlotPublicView } {
    const rec = this.requireMutableRecord(mergeId);
    const ts = this.now();
    if (typeof opts?.instruction === 'string' && opts.instruction.trim().length > 0) {
      rec.plan.instruction = sanitizeTrajectoryText(opts.instruction.trim(), 2000);
    }
    rec.plan.mergeMode = 'agent_semantic';
    rec.explicitFileChoices = {};
    this.invalidatePlanApproval(rec, {
      clearFrozenCandidate: true,
      downgradeSlotStatus: true,
    });
    const allPaths = Array.from(
      new Set([
        ...Object.keys(rec.baselineTargetDigests),
        ...rec.plan.filePlans.map((f) => f.relativePath),
      ]),
    ).sort();
    const stagedRoot = ensurePrivateUserDir(
      path.join(rec.plan.privateStagingDir ?? path.join(this.stagingDir, mergeId), 'staged'),
    );
    this.recomputeFilePlans(rec, allPaths, stagedRoot);
    rec.plan.updatedAt = ts;
    const slot = this.openAgentMergeSlot(mergeId);
    return {
      plan: clonePlanForHost(rec.plan),
      slot,
    };
  }

  /**
   * Opens an isolated merge staging slot under `BatonPassSlots/merge-staging/<mergeId>/slot/`
   * (NEVER `Library/Caches`):
   * - Populates `inputs/{base, A, B, ...}/` + `inputs/MERGE_BRIEF.md` with OS-enforced read-only
   *   permissions (`0o400` files, `0o500` directories).
   * - Initializes writable `output/` from the target workspace baseline.
   * - Registers a `kind: 'merge_slot'` entry in `DesiredMountTable` (if configured).
   * - Returns strictly sanitized `AgentMergeStagingSlotPublicView` (ZERO `hostPath`).
   */
  openAgentMergeSlot(mergeId: string): AgentMergeStagingSlotPublicView {
    const rec = this.requireMutableRecord(mergeId);
    const { plan } = rec;
    const ts = this.now();

    // If an open/submitted slot already exists, ONLY reuse it if its directories still exist on
    // disk AND it is still registered in mountTable (Stage 7.3 P0-3). Also refresh live decisions (P0-2).
    if (
      plan.agentMergeSlot &&
      plan.agentMergeSlot.status !== 'cancelled' &&
      plan.agentMergeSlot.status !== 'committed' &&
      rec.slotHostPaths
    ) {
      const dirsValid =
        isRealDirectoryNoSymlink(rec.slotHostPaths.slotRootDir) &&
        isRealDirectoryNoSymlink(rec.slotHostPaths.inputsDir) &&
        isRealDirectoryNoSymlink(rec.slotHostPaths.outputDir);
      const mountValid =
        !this.mountTable ||
        !this.mountTable.getEntryBySlotId ||
        Boolean(this.mountTable.getEntryBySlotId(plan.agentMergeSlot.slotId));
      if (dirsValid && mountValid) {
        const liveDecisions = this.gatherActiveDecisions(
          plan.targetBranchId,
          plan.taskId,
          this.getInlineDecisionsForRecord(rec),
        );
        const refreshedConstraints = formatMandatoryConstraintsFromDecisions(liveDecisions, ts);
        if (!stringArraysEqual(plan.agentMergeSlot.mandatoryConstraints, refreshedConstraints)) {
          plan.agentMergeSlot.mandatoryConstraints = refreshedConstraints;
          plan.agentMergeSlot.updatedAt = ts;
          plan.updatedAt = ts;
          this.persistRegistry();
        }
        return cloneSlotPublicView(plan.agentMergeSlot);
      }
      // Stale/unmounted slot from prior process -> invalidate old approval & recreate cleanly
      this.invalidatePlanApproval(rec, {
        clearFrozenCandidate: true,
        downgradeSlotStatus: true,
      });
    }

    const mergeStagingRoot = assertPersistentNonCachePath(
      plan.privateStagingDir ?? path.join(this.stagingDir, mergeId),
      'merge-slot staging root',
    );
    ensurePrivateUserDir(mergeStagingRoot);

    const slotId = `mslot_${ts.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const slotRootDir = path.join(mergeStagingRoot, 'slot');
    removeStagingSubtreeSafe(slotRootDir);
    ensurePrivateUserDir(slotRootDir);

    const inputsDir = ensurePrivateUserDir(path.join(slotRootDir, 'inputs'));
    const outputDir = ensurePrivateUserDir(path.join(slotRootDir, 'output'));

    // 1. Copy frozen Base & all selected nodes into `inputs/{base, A, B, ...}/`
    const inputDirsByAlias: Record<string, string> = {};
    const orderedAliases = ['base', ...plan.selectedNodes.map((n) => n.alias)];
    for (const alias of orderedAliases) {
      const srcDir = rec.frozenDirsByAlias[alias];
      if (!srcDir) {
        throw new MultiNodeMergeError(
          'SNAPSHOT_UNAVAILABLE',
          `Frozen snapshot directory missing for alias "${alias}" in merge "${mergeId}"`,
        );
      }
      const dstAliasDir = path.join(inputsDir, alias);
      copyDirectoryNonSymlinkSafe(srcDir, dstAliasDir, { dirMode: 0o700, fileMode: 0o600 });
      inputDirsByAlias[alias] = dstAliasDir;
    }

    // 2. Initialize writable `output/` from target baseline (real non-symlink copy)
    copyDirectoryNonSymlinkSafe(rec.targetHostPath, outputDir, { dirMode: 0o700, fileMode: 0o600 });

    // 3. Gather authoritative LIVE mandatory confirmed human decisions (Stage 7.3 P0-2: never resurrect retracted decisions)
    const activeDecisions = this.gatherActiveDecisions(
      plan.targetBranchId,
      plan.taskId,
      this.getInlineDecisionsForRecord(rec),
    );
    rec.capturedDecisions = activeDecisions;
    const mandatoryConstraints = formatMandatoryConstraintsFromDecisions(activeDecisions, ts);

    const expectedRelativeFiles = plan.filePlans
      .filter((f) => f.selected && f.layer === 'agent_semantic_slot')
      .map((f) => f.relativePath);

    // 4. Register into DesiredMountTable (`kind: 'merge_slot'`) first so MERGE_BRIEF.md carries exact Guest paths
    let mountName: string;
    let guestRootPath: string;
    let slotGrantGen: number | undefined;
    const realSlotRoot = fs.realpathSync(slotRootDir);

    if (this.mountTable) {
      const currentSnap = this.mountTable.snapshot();
      slotGrantGen = currentSnap.grantGeneration > 0 ? currentSnap.grantGeneration : undefined;
      const registered = this.mountTable.registerMergeSlot({
        hostPath: realSlotRoot,
        readOnly: false,
        slotId,
        grantId: plan.targetGrantId,
        branchId: plan.targetBranchId,
        ...(slotGrantGen !== undefined ? { grantGeneration: slotGrantGen } : {}),
      });
      mountName = registered.entry.mountName;
      guestRootPath = registered.publicView.guestPath;
    } else {
      mountName = `${MERGE_SLOT_MOUNT_PREFIX}${crypto.randomBytes(4).toString('hex')}`;
      guestRootPath = buildGuestMountPath(mountName);
    }

    const readOnlyInputPaths: Record<string, string> = {};
    for (const alias of orderedAliases) {
      readOnlyInputPaths[alias] = `${guestRootPath}/inputs/${alias}`;
    }
    const mergeBriefGuestPath = `${guestRootPath}/inputs/MERGE_BRIEF.md`;
    const writableOutputGuestPath = `${guestRootPath}/output`;
    const submitMcpHint = `bp_tree_propose_merge({ mergeId: "${mergeId}", submit: true, summary: "<你的跨文件融合摘要与一致性自检结论>" })`;
    const submitCliHint = `bp merge-propose --merge-id ${mergeId} --submit --summary "<融合摘要>"`;

    // 5. Write read-only `inputs/MERGE_BRIEF.md` containing verbatim human instruction, Guest paths, consistency rules & submit command
    const briefLines: string[] = [
      `# Multi-Node Semantic Merge Brief (${mergeId})`,
      '',
      '## Human Fusion Goal (Verbatim)',
      plan.instruction || '(No additional natural-language directive supplied)',
      '',
      '## Guest Mount Paths',
      `- **Brief (Read-Only)**: \`${mergeBriefGuestPath}\``,
      ...orderedAliases.map((alias) => `- **Input ${alias} (Read-Only)**: \`${readOnlyInputPaths[alias]}\``),
      `- **Writable Output Directory**: \`${writableOutputGuestPath}\``,
      '',
      '## Selected Nodes',
      ...plan.selectedNodes.map(
        (n) =>
          `- **${n.alias}** (${n.nodeId}): branch="${n.branchLabel}", node="${n.nodeLabel}"${
            n.premise ? `, premise="${n.premise}"` : ''
          }${n.harnessLabel ? `, harness=${n.harnessLabel}` : ''}`,
      ),
      '',
      '## Expected Relative Files To Produce Under `output/`',
      ...(expectedRelativeFiles.length > 0
        ? expectedRelativeFiles.map((f) => `- \`${f}\``)
        : ['- (Inspect inputs/ and write coherent fused files under output/)']),
      '',
      '## Cross-File Semantic Consistency Requirements',
      '- Do NOT merely stitch whole files together when their contents contradict each other.',
      '- Reconcile all cross-file references (e.g. agenda/schedule, JSON config fields such as budget/layout/refreshments, checklists, and companion docs) so every file under `output/` tells one coherent story matching the Human Fusion Goal.',
      '- Keep files not needing changes untouched unless alignment is required.',
      '',
      '## Node Diff Summary vs Base',
      ...plan.filePlans.map(
        (f) =>
          `- \`${f.relativePath}\` [${f.layer} / ${f.action}] changedBy=[${f.changedByNodeIds
            .map((id) => plan.selectedNodes.find((n) => n.nodeId === id)?.alias ?? id)
            .join(', ')}]: ${f.reason}`,
      ),
      '',
      '## Mandatory Human Decisions (Must Preserve)',
      ...(mandatoryConstraints.length > 0
        ? mandatoryConstraints.map((c) => `- ${c}`)
        : ['- (No active verified human decisions)']),
      '',
      '## How To Submit When Ready',
      `- MCP tool: \`${submitMcpHint}\``,
      `- CLI alternative: \`${submitCliHint}\``,
      '',
      '## Isolation Rules',
      '- `inputs/` is strictly READ-ONLY.',
      '- Write merged artifacts ONLY inside `output/`.',
      '- Do NOT modify live workspace mounts directly; the Host will independently verify `output/` and ask the human for final confirmation.',
      '',
    ];
    const briefFilePath = path.join(inputsDir, 'MERGE_BRIEF.md');
    writeFileAtomicSync(briefFilePath, Buffer.from(briefLines.join('\n'), 'utf8'), {
      mode: 0o600,
      privateDirCheck: false,
    });

    // 6. Enforce OS-level read-only permissions on `inputs/` (files 0o400, dirs 0o500)
    enforceReadOnlyTree(inputsDir);

    const handoffPrompt = [
      `请在 BatonPass 隔离语义融合槽（mergeId: ${mergeId}）中完成多节点深度融合，不要直接修改主线共享目录：`,
      `1. 先阅读融合任务单：${mergeBriefGuestPath}`,
      `2. 对比只读版本（${orderedAliases.map((a) => `${a}: ${readOnlyInputPaths[a]}`).join('；')}），按我的融合目标「${plan.instruction || '融合选定节点改动'}」生成内容高度一致、跨文件无矛盾的最终版本并写入：${writableOutputGuestPath}`,
      `3. 写完并自检跨文件一致性后，调用 ${submitMcpHint} 提交，等待我在宿主机过程树里预览确认合入。`,
    ].join('\n');

    const slotView: AgentMergeStagingSlotPublicView = {
      mergeId,
      slotId,
      mountName,
      guestRootPath,
      readOnlyInputPaths,
      mergeBriefGuestPath,
      writableOutputGuestPath,
      instruction: plan.instruction,
      mandatoryConstraints,
      expectedRelativeFiles,
      handoffPrompt,
      status: 'open',
      createdAt: ts,
      updatedAt: ts,
    };

    rec.slotHostPaths = {
      mergeId,
      slotId,
      slotRootDir: realSlotRoot,
      inputsDir: path.join(realSlotRoot, 'inputs'),
      inputDirsByAlias: Object.fromEntries(
        orderedAliases.map((a) => [a, path.join(realSlotRoot, 'inputs', a)]),
      ),
      briefFilePath: path.join(realSlotRoot, 'inputs', 'MERGE_BRIEF.md'),
      outputDir: path.join(realSlotRoot, 'output'),
    };
    rec.slotGrantGeneration = slotGrantGen;
    plan.agentMergeSlot = slotView;
    plan.updatedAt = ts;
    this.recomputePlanSummaryStatus(plan);
    this.persistRegistry();

    return cloneSlotPublicView(slotView);
  }

  /**
   * Records that a Harness finished writing its merged output inside the isolated `output/`
   * directory. Strictly NEVER overwrites the live target workspace.
   */
  submitAgentMergeOutput(
    mergeId: string,
    input: SubmitAgentMergeOutputInput,
  ): AgentMergeStagingSlotPublicView {
    const rec = this.requireMutableRecord(mergeId);
    const slot = rec.plan.agentMergeSlot;
    if (!slot || !rec.slotHostPaths) {
      throw new MultiNodeMergeError(
        'SLOT_NOT_OPEN',
        `Merge plan "${mergeId}" does not have an open agent merge slot`,
      );
    }
    if (slot.status === 'cancelled' || slot.status === 'committed') {
      throw new MultiNodeMergeError(
        'INVALID_STATE',
        `Cannot submit output to merge slot in terminal status "${slot.status}"`,
      );
    }

    // Verify output directory exists and is not a symlink
    const outStat = fs.lstatSync(rec.slotHostPaths.outputDir);
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      throw new MultiNodeMergeError(
        'SECURITY_VIOLATION',
        `Merge slot output directory is missing or unsafe for "${mergeId}"`,
      );
    }

    const ts = this.now();
    const safeAgent = sanitizeAgentSessionIdentity(input.agent);
    const cleanSummary = sanitizeTrajectoryText(input.summary, 600) || 'Harness 已提交合入结果';

    // Stage 7.3 P0-1: New agent submission invalidates any prior frozen candidate & approvalToken
    if (rec.frozenCandidateBundle || rec.plan.approvalToken || slot.approvalToken) {
      this.invalidatePlanApproval(rec, {
        clearFrozenCandidate: true,
        downgradeSlotStatus: false,
      });
    } else {
      this.bumpPlanRevision(rec.plan);
    }

    if (safeAgent) {
      slot.submittedBy = safeAgent;
    }
    slot.submittedSummary = cleanSummary;
    slot.status = 'agent_submitted';
    slot.updatedAt = ts;
    this.recomputePlanSummaryStatus(rec.plan);
    rec.plan.updatedAt = ts;
    this.persistRegistry();

    return cloneSlotPublicView(slot);
  }

  /**
   * Host-side independent verification of `output/` produced by a Harness (Stage 7.3 P0-1 / P0-2 / P1-1):
   * - Rejects any symlink or `.git` path inside `output/` (fail-closed).
   * - Independently scans `output/` and diffs every file against the live target baseline.
   * - Rejects zero-effective-change outputs (`noEffectiveChanges = true`, `readyForHumanConfirm = false`)
   *   unless caller explicitly sets `opts.allowNoOp = true`.
   * - Audits active confirmed decisions LIVE from `HumanDecisionStore` (never resurrecting retracted decisions).
   * - On pass: copies verified Layer 3 files into an **unmounted** private immutable host directory
   *   `<stagingDir>/<mergeId>/verified-candidates/<approvalToken>/` (`0o400` files / `0o500` dirs),
   *   captures `frozenCandidateDigest`, `verifiedActiveDecisionIds`, and `verifiedDependencyDigests`,
   *   mints a single-use `approvalToken`, increments `planRevision`, and transitions to `verified_ready`.
   */
  verifyAgentMergeOutput(
    mergeId: string,
    opts?: VerifyAgentMergeOutputOptions,
  ): VerifyAgentMergeOutputResult {
    const rec = this.requireMutableRecord(mergeId);
    const slot = rec.plan.agentMergeSlot;
    if (!slot || !rec.slotHostPaths) {
      throw new MultiNodeMergeError(
        'SLOT_NOT_OPEN',
        `Merge plan "${mergeId}" does not have an open agent merge slot to verify`,
      );
    }
    if (slot.status === 'cancelled' || slot.status === 'committed') {
      throw new MultiNodeMergeError(
        'INVALID_STATE',
        `Cannot verify merge slot in terminal status "${slot.status}"`,
      );
    }

    const ts = this.now();
    // 1. Fail-closed scan of `output/` (rejects symlinks & .git)
    const outputFiles = scanDirectoryFilesStrict(rec.slotHostPaths.outputDir, {
      rejectSymlinks: true,
      rejectGitSegments: true,
    });
    const liveTargetFiles = scanDirectoryFilesStrict(rec.targetHostPath);

    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const unchanged: string[] = [];

    for (const [rel, outInfo] of outputFiles.entries()) {
      const targetInfo = liveTargetFiles.get(rel);
      if (!targetInfo) {
        added.push(rel);
      } else if (targetInfo.sha256 !== outInfo.sha256) {
        modified.push(rel);
      } else {
        unchanged.push(rel);
      }
    }
    for (const rel of liveTargetFiles.keys()) {
      if (!outputFiles.has(rel)) {
        deleted.push(rel);
      }
    }
    added.sort();
    modified.sort();
    deleted.sort();
    unchanged.sort();

    // 2. Verify expected Layer 3 relative files (include any currently selected Layer 3 filePlans)
    const expectedFilesList = Array.from(
      new Set([
        ...slot.expectedRelativeFiles,
        ...rec.plan.filePlans
          .filter((fp) => fp.selected && fp.layer === 'agent_semantic_slot')
          .map((fp) => fp.relativePath),
      ]),
    ).sort();
    slot.expectedRelativeFiles = expectedFilesList;
    const expectedSet = new Set(expectedFilesList);
    const expectedFileChecks: VerifyAgentMergeOutputResult['expectedFileChecks'] = [];
    for (const rel of expectedFilesList) {
      const outInfo = outputFiles.get(rel);
      const targetInfo = liveTargetFiles.get(rel);
      expectedFileChecks.push({
        relativePath: rel,
        existsInOutput: Boolean(outInfo),
        changedFromTarget: Boolean(
          outInfo && (!targetInfo || targetInfo.sha256 !== outInfo.sha256),
        ),
        ...(outInfo ? { sha256: outInfo.sha256 } : {}),
      });
    }

    const unexpectedModifiedFiles = [...added, ...modified, ...deleted]
      .filter((rel) => !expectedSet.has(rel))
      .sort();

    // 3. Independent audit against authoritative LIVE confirmed human decisions (Stage 7.3 P0-2)
    const activeDecisions = this.gatherActiveDecisions(
      rec.plan.targetBranchId,
      rec.plan.taskId,
      this.getInlineDecisionsForRecord(rec),
    );
    rec.capturedDecisions = activeDecisions;
    slot.mandatoryConstraints = formatMandatoryConstraintsFromDecisions(activeDecisions, ts);
    const verifiedActiveDecisionIds = extractActiveDecisionIds(activeDecisions, ts);

    const slotDecisionConflicts: FieldMergeDecisionConflict[] = [];
    const filesToAudit = new Set<string>([...expectedFilesList, ...added, ...modified]);
    for (const rel of filesToAudit) {
      const outInfo = outputFiles.get(rel);
      if (!outInfo) continue;
      slotDecisionConflicts.push(
        ...detectFileDecisionConflicts(
          outInfo.absPath,
          rel,
          activeDecisions,
          ts,
          this.spreadsheetAdapter.parseWorkbook,
          rec.spreadsheetMapping,
        ),
      );
    }

    // Replace any stale conflicts for files just audited in `output/` while keeping Layer 1/2 conflicts intact
    const nonSlotConflicts = rec.plan.decisionConflicts.filter((c) => !filesToAudit.has(c.visitId));
    const mergedDecisionConflicts = deduplicateDecisionConflicts([
      ...nonSlotConflicts,
      ...slotDecisionConflicts,
    ]);
    rec.plan.decisionConflicts = mergedDecisionConflicts;

    const totalVerifiedDiffCount = added.length + modified.length + deleted.length;
    const effectiveExpectedChanges = expectedFileChecks.filter((c) => c.changedFromTarget).length;
    const noEffectiveChanges =
      totalVerifiedDiffCount === 0 ||
      (expectedFileChecks.length > 0 && effectiveExpectedChanges === 0);
    slot.totalVerifiedDiffCount = totalVerifiedDiffCount;
    slot.noEffectiveChanges = noEffectiveChanges;

    const missingExpected = expectedFileChecks.filter((c) => !c.existsInOutput);
    const readyForHumanConfirm =
      missingExpected.length === 0 && (!noEffectiveChanges || opts?.allowNoOp === true);

    // Compute non-written workspace dependency digests (Stage 7.3 P1-1)
    const writeSetPaths = new Set<string>([
      ...expectedFilesList,
      ...rec.plan.filePlans
        .filter((f) => f.selected && f.action !== 'skip_unchanged')
        .map((f) => f.relativePath),
    ]);
    const verifiedDependencyDigests = computeWorkspaceDependencyDigestsFromScan(
      liveTargetFiles,
      writeSetPaths,
    );

    // 4. Freeze unmounted immutable candidate bundle on pass, OR invalidate approval on fail (Stage 7.3 P0-1)
    if (readyForHumanConfirm) {
      const approvalToken = this.mintApprovalToken();
      const mergeStagingRoot = assertPersistentNonCachePath(
        rec.plan.privateStagingDir ?? path.join(this.stagingDir, mergeId),
        'verified-candidates staging root',
      );
      const verifiedCandidatesRoot = ensurePrivateUserDir(
        path.join(mergeStagingRoot, 'verified-candidates'),
      );
      const candidateDir = ensurePrivateUserDir(path.join(verifiedCandidatesRoot, approvalToken));
      const candidateFilesDir = ensurePrivateUserDir(path.join(candidateDir, 'files'));

      const frozenFiles: Record<string, FrozenCandidateFileEntry> = {};
      const manifestDigestInput: Record<string, { sha256: string; size: number }> = {};

      for (const rel of expectedFilesList) {
        const normalizedRel = normalizeSafeRelativePath(rel);
        if (!normalizedRel) {
          removeStagingSubtreeSafe(candidateDir);
          throw new MultiNodeMergeError(
            'SECURITY_VIOLATION',
            `Unsafe expected Layer 3 relative path: "${rel}"`,
          );
        }
        const outAbs = assertNoSymlinkPathInsideRoot(rec.slotHostPaths.outputDir, normalizedRel);
        const st = fs.lstatSync(outAbs);
        if (st.isSymbolicLink() || !st.isFile()) {
          removeStagingSubtreeSafe(candidateDir);
          throw new MultiNodeMergeError(
            'SECURITY_VIOLATION',
            `Refusing symlink or non-file in Layer 3 output: "${normalizedRel}"`,
          );
        }
        const bytes = fs.readFileSync(outAbs);
        const digest = sha256Buffer(bytes);
        const frozenDst = ensureSafeParentDirsInsideRoot(candidateFilesDir, normalizedRel, 0o700);
        writeFileAtomicSync(frozenDst, bytes, { mode: 0o600, privateDirCheck: false });
        frozenFiles[normalizedRel] = {
          relativePath: normalizedRel,
          sha256: digest,
          size: bytes.length,
        };
        manifestDigestInput[normalizedRel] = { sha256: digest, size: bytes.length };
      }

      const frozenCandidateDigest = computeCanonicalDigest(manifestDigestInput);
      const candidateManifest = {
        version: 1,
        mergeId,
        approvalToken,
        verifiedAt: ts,
        frozenCandidateDigest,
        files: frozenFiles,
        verifiedActiveDecisionIds,
        verifiedDependencyDigests,
      };
      writeFileAtomicSync(
        path.join(candidateDir, 'candidate-manifest.json'),
        Buffer.from(`${JSON.stringify(candidateManifest, null, 2)}\n`, 'utf8'),
        { mode: 0o600, privateDirCheck: false },
      );

      // OS-level read-only lock on unmounted frozen candidate bundle (dirs 0o500, files 0o400)
      enforceReadOnlyTree(candidateDir);

      // Remove any superseded previous frozen candidate directory
      const previousCandidateDir = rec.frozenCandidateBundle?.candidateDir;
      if (previousCandidateDir && previousCandidateDir !== candidateDir) {
        removeStagingSubtreeSafe(previousCandidateDir);
      }

      rec.frozenCandidateBundle = {
        approvalToken,
        candidateDir,
        frozenCandidateDigest,
        files: frozenFiles,
        verifiedAt: ts,
        verifiedActiveDecisionIds: [...verifiedActiveDecisionIds],
        verifiedDependencyDigests: { ...verifiedDependencyDigests },
      };
      rec.verifiedDependencyDigests = { ...verifiedDependencyDigests };
      rec.planActiveDecisionIds = [...verifiedActiveDecisionIds];

      for (const fp of rec.plan.filePlans) {
        if (fp.layer === 'agent_semantic_slot' && expectedSet.has(fp.relativePath)) {
          fp.conflictCount = 0;
          fp.reason = `隔离合入槽输出已冻结为不可变候选并通过宿主机独立校验，等待人工确认后原子写入主线`;
        }
      }

      slot.status = 'verified_ready';
      slot.approvalToken = approvalToken;
      slot.frozenCandidateDigest = frozenCandidateDigest;
      slot.verifiedAt = ts;
      slot.verifiedActiveDecisionIds = [...verifiedActiveDecisionIds];
      slot.verifiedDependencyDigests = { ...verifiedDependencyDigests };

      rec.plan.approvalToken = approvalToken;
      rec.plan.dependencyDigests = { ...verifiedDependencyDigests };
      delete rec.plan.staleReasons;
      this.bumpPlanRevision(rec.plan);
    } else {
      const failReasons: string[] = [];
      if (missingExpected.length > 0) {
        failReasons.push(
          `缺失预期输出文件：${missingExpected.map((m) => m.relativePath).join(', ')}`,
        );
      }
      if (noEffectiveChanges && opts?.allowNoOp !== true) {
        failReasons.push(
          '隔离融合槽 output/ 相对当前主线无任何有效文件改动，请先产出实质修改或取消本次合并',
        );
      }
      this.invalidatePlanApproval(rec, {
        clearFrozenCandidate: true,
        downgradeSlotStatus: true,
      });
      rec.plan.staleReasons = failReasons.map((r) => sanitizeTrajectoryText(r, 280));
      rec.plan.dependencyDigests = { ...verifiedDependencyDigests };
    }

    const summaryParts: string[] = [
      `宿主机独立核验完成：相对主线新增 ${added.length}、修改 ${modified.length}、删除 ${deleted.length}`,
    ];
    if (noEffectiveChanges && opts?.allowNoOp !== true) {
      summaryParts.push('当前 output/ 无任何有效改动（未进入可确认状态）');
    }
    if (missingExpected.length > 0) {
      summaryParts.push(
        `缺失预期输出文件：${missingExpected.map((m) => m.relativePath).join(', ')}`,
      );
    }
    if (unexpectedModifiedFiles.length > 0) {
      summaryParts.push(
        `额外变更文件（将忽略除非明确勾选）：${unexpectedModifiedFiles.join(', ')}`,
      );
    }
    if (slotDecisionConflicts.length > 0) {
      summaryParts.push(
        `检测到 ${slotDecisionConflicts.length} 项与已确认人类决定的冲突（已原样保留，请人工审阅确认）`,
      );
    } else {
      summaryParts.push('活跃人类决定核对通过（0 冲突）');
    }
    if (readyForHumanConfirm) {
      summaryParts.push('已冻结不可变候选版本，等待人工确认后原子合入主线');
    }

    const verificationSummary = sanitizeTrajectoryText(summaryParts.join('；'), 600);
    const verifiedFileDiffs: VerifiedMergeSlotFileDiff[] = [];
    for (const rel of added) {
      verifiedFileDiffs.push(
        buildSanitizedFileDiffPreview(rel, 'added', outputFiles.get(rel)?.absPath ?? null, null),
      );
    }
    for (const rel of modified) {
      verifiedFileDiffs.push(
        buildSanitizedFileDiffPreview(
          rel,
          'modified',
          outputFiles.get(rel)?.absPath ?? null,
          liveTargetFiles.get(rel)?.absPath ?? null,
        ),
      );
    }
    for (const rel of deleted) {
      verifiedFileDiffs.push(buildSanitizedFileDiffPreview(rel, 'deleted', null, null));
    }
    slot.verifiedFileDiffs = verifiedFileDiffs;
    slot.verificationSummary = verificationSummary;
    slot.updatedAt = ts;

    this.recomputePlanSummaryStatus(rec.plan);
    rec.plan.updatedAt = ts;
    this.persistRegistry();

    return {
      plan: clonePlanForHost(rec.plan),
      slot: cloneSlotPublicView(slot),
      diffAgainstTarget: { added, modified, deleted, unchanged },
      expectedFileChecks,
      unexpectedModifiedFiles,
      decisionConflicts: mergedDecisionConflicts.map((c) => ({ ...c })),
      verificationSummary,
      readyForHumanConfirm,
    };
  }

  // -------------------------------------------------------------------------
  // 4. Atomic Human-Confirmed Commit (`commitMultiNodeMerge`)
  // -------------------------------------------------------------------------

  /**
   * Atomically commits a human-confirmed multi-node merge plan through `DurableOperationLog`
   * (`kind: 'candidate_publish'`), with pre-publish live digest & grant re-verification, full
   * read-back verification, Layer 3 merge-slot release, and true multi-parent DAG node sealing
   * (`mergeParentNodeIds: [nodeA, nodeB, ...]`) in `ProcessTreeStore`.
   */
  async commitMultiNodeMerge(
    mergeId: string,
    opts: CommitMultiNodeMergeOptions,
  ): Promise<CommitMultiNodeMergeResult> {
    const rec = this.records.get(mergeId);
    if (!rec) {
      throw new MultiNodeMergeError('PLAN_NOT_FOUND', `Merge plan "${mergeId}" not found`);
    }

    const mergeParentNodeIds = rec.plan.selectedNodes.map((n) => n.nodeId);

    // 1. Strictly require explicit human confirmation
    if (opts.humanConfirmed !== true) {
      return {
        status: 'rejected_not_confirmed',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: '必须经过人类明确确认（humanConfirmed: true）后才允许合入主线',
      };
    }

    // 2. Reject cancelled plans; handle idempotent replay on already-committed plans
    if (rec.plan.status === 'cancelled') {
      return {
        status: 'rejected_cancelled',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: '合并计划已取消，无法提交',
      };
    }

    const operationLog = opts.operationLog ?? this.operationLog;
    if (!operationLog) {
      throw new MultiNodeMergeError(
        'INVALID_INPUT',
        'commitMultiNodeMerge requires a DurableOperationLog (operationLog option or constructor dependency)',
      );
    }

    if (rec.plan.status === 'committed' && rec.plan.committedTxId) {
      const committedIntent = operationLog.getIntent(rec.plan.committedTxId);
      if (committedIntent && committedIntent.status === 'reconciled') {
        return {
          status: 'committed',
          txId: rec.plan.committedTxId,
          ...(rec.plan.committedNodeId ? { committedNodeId: rec.plan.committedNodeId } : {}),
          mergeParentNodeIds,
          ...(committedIntent.candidateValueDigest
            ? { mergedTargetDigest: committedIntent.candidateValueDigest }
            : {}),
          appliedFiles: [],
          readbackVerified: true,
          alreadyApplied: true,
          decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
          plan: clonePlanForHost(rec.plan),
          reason: '本次多节点合并已提交并完成对账，幂等返回',
        };
      }
    }

    // Stage 7.3 P0-1: Validate single-use approvalToken when provided or explicitly required
    if (opts.requireApprovalToken === true || opts.approvalToken !== undefined) {
      const expectedToken = rec.plan.approvalToken ?? rec.plan.agentMergeSlot?.approvalToken;
      const providedToken = typeof opts.approvalToken === 'string' ? opts.approvalToken.trim() : '';
      if (!expectedToken || !providedToken || providedToken !== expectedToken) {
        if (!rec.plan.staleReasons || rec.plan.staleReasons.length === 0) {
          this.appendStaleReason(
            rec.plan,
            '审批令牌已失效或与最新合并方案版本不匹配，请刷新预览或重新核验后再确认合入',
          );
          rec.plan.updatedAt = this.now();
          this.persistRegistry();
        }
        return {
          status: 'rejected_approval_stale',
          mergeParentNodeIds,
          appliedFiles: [],
          readbackVerified: false,
          decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
          plan: clonePlanForHost(rec.plan),
          reason: '审批令牌已失效或与最新合并方案版本不匹配，请重新预览或核验后再确认合入',
        };
      }
    }

    // Apply optional one-shot selections & conflict resolutions before validating readiness
    if (opts.selectedFiles && rec.plan.status !== 'committed') {
      const allowed = new Set(
        opts.selectedFiles.map((p) => normalizeSafeRelativePath(p) ?? p),
      );
      for (const fp of rec.plan.filePlans) {
        fp.selected = allowed.has(fp.relativePath);
      }
      this.recomputePlanSummaryStatus(rec.plan);
    }
    if (opts.conflictResolutions && rec.plan.status !== 'committed') {
      for (const res of opts.conflictResolutions) {
        this.resolveConflictChoice(mergeId, res);
      }
    }

    const verifyGrant = (): { valid: boolean; reason?: string } => {
      if (opts.verifyGrantValid) {
        return normalizeGrantValidity(opts.verifyGrantValid(opts.approvalGrantGeneration));
      }
      if (this.defaultVerifyGrantValid) {
        return normalizeGrantValidity(
          this.defaultVerifyGrantValid(rec.plan.targetGrantId, opts.approvalGrantGeneration),
        );
      }
      if (this.resolveGrant) {
        const g = this.resolveGrant(rec.plan.targetGrantId);
        if (!g || !g.enabled) {
          return { valid: false, reason: `Grant "${rec.plan.targetGrantId}" is missing or disabled` };
        }
        if (g.mode === 'ro') {
          return { valid: false, reason: `Grant "${rec.plan.targetGrantId}" is read-only` };
        }
      }
      return { valid: true };
    };

    // 3. Initial grant validity check
    const initialGrant = verifyGrant();
    if (!initialGrant.valid) {
      return {
        status: 'rejected_grant_invalid',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: `授权校验未通过，拒绝写入：${initialGrant.reason ?? 'invalid grant'}`,
      };
    }

    // 4. Reject if target is locked in DurableOperationLog
    if (operationLog.isTargetLocked(rec.targetHostPath)) {
      return {
        status: 'rejected_target_locked',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: '目标工作目录在持久操作日志中处于未决核对锁定状态，拒绝写入',
      };
    }

    // 5. Validate all selected items are conflict-free and Layer 3 is host-verified
    const selectedPlans = rec.plan.filePlans.filter(
      (f) => f.selected && f.action !== 'skip_unchanged',
    );
    const unresolvedLayer2 = selectedPlans.filter(
      (f) =>
        f.layer !== 'agent_semantic_slot' &&
        (f.conflictCount > 0 || f.action === 'hold_conflict'),
    );
    if (unresolvedLayer2.length > 0) {
      return {
        status: 'rejected_unresolved_conflict',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: `尚有 ${unresolvedLayer2.length} 份文件存在未解冲突（${unresolvedLayer2
          .map((f) => f.relativePath)
          .join(', ')}），请先明确选择后再确认合入`,
      };
    }

    const selectedLayer3 = selectedPlans.filter((f) => f.layer === 'agent_semantic_slot');
    if (
      selectedLayer3.length > 0 &&
      rec.plan.status !== 'committed' &&
      (rec.plan.agentMergeSlot?.status !== 'verified_ready' ||
        rec.plan.status !== 'agent_submitted_ready')
    ) {
      const noOpHint = rec.plan.agentMergeSlot?.noEffectiveChanges
        ? '隔离融合槽 output/ 相对主线无有效改动，拒绝空合入'
        : 'Layer 3 复杂文件尚未完成隔离槽产出与宿主机独立校验，拒绝写入主线';
      return {
        status: 'rejected_awaiting_agent_output',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: noOpHint,
      };
    }

    // Stage 7.3 P0-1: Verify immutable unmounted frozen candidate bundle integrity before commit
    if (selectedLayer3.length > 0 && rec.plan.status !== 'committed') {
      const bundleCheck = verifyFrozenCandidateBundleOnDisk(
        rec.frozenCandidateBundle,
        selectedLayer3.map((f) => f.relativePath),
      );
      const slotDigestMismatch =
        rec.plan.agentMergeSlot?.frozenCandidateDigest &&
        rec.frozenCandidateBundle?.frozenCandidateDigest !==
          rec.plan.agentMergeSlot.frozenCandidateDigest;
      if (!bundleCheck.valid || slotDigestMismatch) {
        const reason = `冻结的不可变候选产物校验失败（${
          slotDigestMismatch ? '摘要不一致' : (bundleCheck.reason ?? '产物缺失或被篡改')
        }），请重新核验隔离融合槽产出`;
        this.invalidatePlanApproval(rec, {
          reason,
          clearFrozenCandidate: true,
          downgradeSlotStatus: true,
        });
        this.recomputePlanSummaryStatus(rec.plan);
        this.persistRegistry();
        return {
          status: 'rejected_approval_stale',
          mergeParentNodeIds,
          appliedFiles: [],
          readbackVerified: false,
          decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
          plan: clonePlanForHost(rec.plan),
          reason,
        };
      }
    }

    // Stage 7.3 P0-2: Live active human decision drift check (retracted/expired/new decisions invalidate prior approval)
    const checkActiveDecisionsLive = (): { drifted: boolean; reason?: string } => {
      if (!this.humanDecisions) return { drifted: false };
      const expectedDecisionIds =
        selectedLayer3.length > 0
          ? (rec.frozenCandidateBundle?.verifiedActiveDecisionIds ??
            rec.plan.agentMergeSlot?.verifiedActiveDecisionIds ??
            rec.planActiveDecisionIds)
          : rec.planActiveDecisionIds;
      if (expectedDecisionIds === undefined) return { drifted: false };
      const nowTs = this.now();
      const liveDecisions = this.gatherActiveDecisions(
        rec.plan.targetBranchId,
        rec.plan.taskId,
        this.getInlineDecisionsForRecord(rec),
      );
      const liveIds = extractActiveDecisionIds(liveDecisions, nowTs);
      if (stringArraysEqual(liveIds, expectedDecisionIds)) {
        return { drifted: false };
      }
      const expectedSet = new Set(expectedDecisionIds);
      const liveSet = new Set(liveIds);
      const removed = expectedDecisionIds.filter((id) => !liveSet.has(id));
      const addedIds = liveIds.filter((id) => !expectedSet.has(id));
      const parts: string[] = [];
      if (removed.length > 0) parts.push(`已撤回或失效：${removed.join(', ')}`);
      if (addedIds.length > 0) parts.push(`新增生效：${addedIds.join(', ')}`);
      return {
        drifted: true,
        reason: `活跃人类决定在预览/核验后发生变化（${parts.join('；')}），旧审批已作废，请重新核验后再确认合入`,
      };
    };

    const initialDecisionCheck = checkActiveDecisionsLive();
    if (initialDecisionCheck.drifted) {
      const reason = initialDecisionCheck.reason!;
      this.invalidatePlanApproval(rec, {
        reason,
        clearFrozenCandidate: selectedLayer3.length > 0,
        downgradeSlotStatus: selectedLayer3.length > 0,
      });
      this.recomputePlanSummaryStatus(rec.plan);
      this.persistRegistry();
      return {
        status: 'rejected_approval_stale',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason,
      };
    }

    // 6. Assemble and freeze verified candidate bundle inside private staging directory
    const mergeStagingRoot = rec.plan.privateStagingDir ?? path.join(this.stagingDir, mergeId);
    const finalBundleDir = ensurePrivateUserDir(path.join(mergeStagingRoot, 'final-bundle'));
    const bundleFilesDir = ensurePrivateUserDir(path.join(finalBundleDir, 'files'));

    interface PreparedBundleItem {
      relativePath: string;
      layer: MultiNodeMergeLayer;
      action: 'write' | 'delete';
      stagedAbsPath?: string;
      bytes?: Buffer;
      expectedSha256?: string;
      size?: number;
      sourceXlsxFilePlan?: MultiNodeFilePlanItem;
    }

    const preparedItems: PreparedBundleItem[] = [];
    for (const fp of selectedPlans) {
      const normalizedRel = normalizeSafeRelativePath(fp.relativePath);
      if (!normalizedRel) {
        return {
          status: 'rejected_security_violation',
          mergeParentNodeIds,
          appliedFiles: [],
          readbackVerified: false,
          decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
          plan: clonePlanForHost(rec.plan),
          reason: `拒绝不安全或受保护路径：${fp.relativePath}`,
        };
      }

      if (fp.action === 'keep_base') {
        // Keep base: only emit write/delete if base differs from captured target baseline
        const baseAbs = path.join(rec.frozenSnapshotDirs.base!, ...normalizedRel.split('/'));
        let baseExists = false;
        try {
          baseExists = fs.lstatSync(baseAbs).isFile();
        } catch {
          baseExists = false;
        }
        const targetBaseline = rec.baselineTargetDigests[normalizedRel];
        if (baseExists) {
          const bytes = fs.readFileSync(baseAbs);
          const digest = sha256Buffer(bytes);
          if (!targetBaseline?.present || targetBaseline.sha256 !== digest) {
            const dst = ensureSafeParentDirsInsideRoot(bundleFilesDir, normalizedRel, 0o700);
            writeFileAtomicSync(dst, bytes, { mode: 0o600, privateDirCheck: false });
            preparedItems.push({
              relativePath: normalizedRel,
              layer: fp.layer,
              action: 'write',
              stagedAbsPath: dst,
              bytes,
              expectedSha256: digest,
              size: bytes.length,
            });
          }
        } else if (targetBaseline?.present) {
          preparedItems.push({
            relativePath: normalizedRel,
            layer: fp.layer,
            action: 'delete',
          });
        }
        continue;
      }

      let sourceAbsPath: string | null = null;
      if (fp.layer === 'file_assembly' && fp.chosenNodeId) {
        const nodeRoot = rec.frozenSnapshotDirs[fp.chosenNodeId];
        if (!nodeRoot) {
          throw new MultiNodeMergeError(
            'SNAPSHOT_UNAVAILABLE',
            `Frozen snapshot missing for chosen node "${fp.chosenNodeId}"`,
          );
        }
        const candidate = path.join(nodeRoot, ...normalizedRel.split('/'));
        try {
          const st = fs.lstatSync(candidate);
          if (st.isFile() && !st.isSymbolicLink()) {
            sourceAbsPath = candidate;
          }
        } catch {
          sourceAbsPath = null;
        }
        if (!sourceAbsPath) {
          preparedItems.push({
            relativePath: normalizedRel,
            layer: fp.layer,
            action: 'delete',
          });
          continue;
        }
      } else if (fp.layer === 'structured_deterministic') {
        const stagedPath = rec.stagedCandidateFiles[normalizedRel];
        if (!stagedPath) {
          throw new MultiNodeMergeError(
            'INVALID_STATE',
            `Staged structured merge file missing for "${normalizedRel}"`,
          );
        }
        sourceAbsPath = stagedPath;
      } else if (fp.layer === 'agent_semantic_slot') {
        // Stage 7.3 P0-1: STRICTLY read Layer 3 artifacts from the unmounted immutable frozen
        // candidate bundle — NEVER re-read writable `output/` and NEVER silently turn a missing
        // file into a deletion!
        const bundle = rec.frozenCandidateBundle;
        const frozenEntry = bundle?.files[normalizedRel];
        if (!bundle || !frozenEntry) {
          const reason = `不可变冻结候选中缺失 Layer 3 文件 "${normalizedRel}"，拒绝静默删除，请重新核验`;
          this.invalidatePlanApproval(rec, {
            reason,
            clearFrozenCandidate: true,
            downgradeSlotStatus: true,
          });
          this.recomputePlanSummaryStatus(rec.plan);
          this.persistRegistry();
          return {
            status: 'rejected_approval_stale',
            mergeParentNodeIds,
            appliedFiles: [],
            readbackVerified: false,
            decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
            plan: clonePlanForHost(rec.plan),
            reason,
          };
        }
        const frozenFilesRoot = path.join(bundle.candidateDir, 'files');
        let frozenAbsPath: string;
        try {
          frozenAbsPath = assertNoSymlinkPathInsideRoot(frozenFilesRoot, normalizedRel);
        } catch {
          const reason = `不可变冻结候选路径校验失败：${normalizedRel}`;
          this.invalidatePlanApproval(rec, {
            reason,
            clearFrozenCandidate: true,
            downgradeSlotStatus: true,
          });
          this.recomputePlanSummaryStatus(rec.plan);
          this.persistRegistry();
          return {
            status: 'rejected_approval_stale',
            mergeParentNodeIds,
            appliedFiles: [],
            readbackVerified: false,
            decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
            plan: clonePlanForHost(rec.plan),
            reason,
          };
        }
        let frozenStat: fs.Stats;
        try {
          frozenStat = fs.lstatSync(frozenAbsPath);
        } catch {
          const reason = `不可变冻结候选文件已缺失：${normalizedRel}，拒绝静默删除，请重新核验`;
          this.invalidatePlanApproval(rec, {
            reason,
            clearFrozenCandidate: true,
            downgradeSlotStatus: true,
          });
          this.recomputePlanSummaryStatus(rec.plan);
          this.persistRegistry();
          return {
            status: 'rejected_approval_stale',
            mergeParentNodeIds,
            appliedFiles: [],
            readbackVerified: false,
            decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
            plan: clonePlanForHost(rec.plan),
            reason,
          };
        }
        if (frozenStat.isSymbolicLink() || !frozenStat.isFile()) {
          return {
            status: 'rejected_security_violation',
            mergeParentNodeIds,
            appliedFiles: [],
            readbackVerified: false,
            decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
            plan: clonePlanForHost(rec.plan),
            reason: `冻结候选文件存在符号链接或非普通文件：${normalizedRel}`,
          };
        }
        const frozenBytes = fs.readFileSync(frozenAbsPath);
        const frozenDigest = sha256Buffer(frozenBytes);
        if (frozenDigest !== frozenEntry.sha256 || frozenBytes.length !== frozenEntry.size) {
          const reason = `不可变冻结候选文件 SHA-256 校验失败（可能已被篡改）：${normalizedRel}`;
          this.invalidatePlanApproval(rec, {
            reason,
            clearFrozenCandidate: true,
            downgradeSlotStatus: true,
          });
          this.recomputePlanSummaryStatus(rec.plan);
          this.persistRegistry();
          return {
            status: 'rejected_approval_stale',
            mergeParentNodeIds,
            appliedFiles: [],
            readbackVerified: false,
            decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
            plan: clonePlanForHost(rec.plan),
            reason,
          };
        }
        const frozenDst = ensureSafeParentDirsInsideRoot(bundleFilesDir, normalizedRel, 0o700);
        writeFileAtomicSync(frozenDst, frozenBytes, { mode: 0o600, privateDirCheck: false });
        preparedItems.push({
          relativePath: normalizedRel,
          layer: fp.layer,
          action: 'write',
          stagedAbsPath: frozenDst,
          bytes: frozenBytes,
          expectedSha256: frozenDigest,
          size: frozenBytes.length,
          ...(getStructuredFileKind(normalizedRel) === 'xlsx' && fp.xlsxCellPlans
            ? { sourceXlsxFilePlan: fp }
            : {}),
        });
        continue;
      }

      if (!sourceAbsPath) continue;
      const st = fs.lstatSync(sourceAbsPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return {
          status: 'rejected_security_violation',
          mergeParentNodeIds,
          appliedFiles: [],
          readbackVerified: false,
          decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
          plan: clonePlanForHost(rec.plan),
          reason: `候选文件存在符号链接或非普通文件：${normalizedRel}`,
        };
      }
      const bytes = fs.readFileSync(sourceAbsPath);
      const digest = sha256Buffer(bytes);
      const frozenDst = ensureSafeParentDirsInsideRoot(bundleFilesDir, normalizedRel, 0o700);
      writeFileAtomicSync(frozenDst, bytes, { mode: 0o600, privateDirCheck: false });
      preparedItems.push({
        relativePath: normalizedRel,
        layer: fp.layer,
        action: 'write',
        stagedAbsPath: frozenDst,
        bytes,
        expectedSha256: digest,
        size: bytes.length,
        ...(getStructuredFileKind(normalizedRel) === 'xlsx' && fp.xlsxCellPlans
          ? { sourceXlsxFilePlan: fp }
          : {}),
      });
    }

    if (preparedItems.length === 0) {
      return {
        status: 'no_op',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: true,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: '所选文件均无实质改动，空操作完成',
      };
    }

    // Compute canonical old & candidate digests over all affected relative paths
    const affectedRelPaths = preparedItems.map((p) => p.relativePath).sort();
    const expectedOldEntries: Record<string, FileDigestEntry> = {};
    const expectedCandidateEntries: Record<string, FileDigestEntry> = {};
    for (const rel of affectedRelPaths) {
      expectedOldEntries[rel] = rec.baselineTargetDigests[rel] ?? { present: false };
    }
    for (const item of preparedItems) {
      expectedCandidateEntries[item.relativePath] =
        item.action === 'write'
          ? { present: true, sha256: item.expectedSha256!, size: item.size! }
          : { present: false };
    }

    const oldAffectedDigest = computeCanonicalDigest(expectedOldEntries);
    const candidateAffectedDigest = computeCanonicalDigest(expectedCandidateEntries);
    const baseTxId = `tx_mmerge_${mergeId.slice(0, 36)}_${computeCanonicalDigest({
      targetHostPath: rec.targetHostPath,
      baseNodeId: rec.plan.baseNodeId,
      oldAffectedDigest,
      candidateAffectedDigest,
    }).slice(0, 12)}`;

    // Advance past prior cancelled/failed attempts while preserving idempotent hit on any reconciled attempt!
    let txId = baseTxId;
    let existingIntent = operationLog.getIntent(txId);
    let retryIndex = 1;
    while (
      existingIntent &&
      (existingIntent.status === 'cancelled' || existingIntent.status === 'failed')
    ) {
      txId = `${baseTxId}_r${retryIndex}`;
      existingIntent = operationLog.getIntent(txId);
      retryIndex += 1;
    }

    // 7. Check idempotent replay vs live target drift BEFORE recording intent
    const liveBeforeIntent = computeAffectedFilesLiveDigest(rec.targetHostPath, affectedRelPaths);
    if (
      existingIntent &&
      existingIntent.status === 'reconciled' &&
      existingIntent.candidateValueDigest === liveBeforeIntent.digest
    ) {
      return {
        status: 'committed',
        txId,
        committedNodeId: rec.plan.committedNodeId,
        mergeParentNodeIds,
        mergedTargetDigest: liveBeforeIntent.digest,
        appliedFiles: preparedItems.map((p) => ({
          relativePath: p.relativePath,
          layer: p.layer,
          action: p.action,
          ...(p.expectedSha256 ? { sha256: p.expectedSha256 } : {}),
        })),
        readbackVerified: true,
        alreadyApplied: true,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: '本次多节点合并已提交并完成对账，幂等返回',
      };
    }

    if (liveBeforeIntent.digest !== oldAffectedDigest) {
      return {
        status: 'rejected_stale_target',
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: '预览后目标工作目录已发生并发变动，已拒绝写入，请重新预览合并方案',
      };
    }

    // Stage 7.3 P1-1: Check non-written workspace context/dependency files (e.g. `theme.json`)
    const affectedRelSet = new Set(affectedRelPaths);
    const expectedDependencyDigests =
      selectedLayer3.length > 0
        ? (rec.frozenCandidateBundle?.verifiedDependencyDigests ??
          rec.plan.agentMergeSlot?.verifiedDependencyDigests ??
          rec.verifiedDependencyDigests ??
          rec.plan.dependencyDigests)
        : (rec.verifiedDependencyDigests ?? rec.plan.dependencyDigests);

    if (opts.ignoreDependencyDrift !== true) {
      const driftedDeps = detectDependencyDigestDrifts(
        rec.targetHostPath,
        expectedDependencyDigests,
        affectedRelSet,
      );
      if (driftedDeps.length > 0) {
        const reason = `关联工作区上下文文件在预览/核验后发生变动（${driftedDeps.join('、')}），旧审批已作废，请重新预览或核验后再确认合入`;
        this.invalidatePlanApproval(rec, {
          reason,
          clearFrozenCandidate: selectedLayer3.length > 0,
          downgradeSlotStatus: selectedLayer3.length > 0,
        });
        this.recomputePlanSummaryStatus(rec.plan);
        this.persistRegistry();
        return {
          status: 'rejected_dependency_drifted',
          mergeParentNodeIds,
          appliedFiles: [],
          readbackVerified: false,
          decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
          plan: clonePlanForHost(rec.plan),
          reason,
        };
      }
    }

    const decisionId = `dec_mmerge_${txId.slice(-12)}`;
    const aliasesSummary = rec.plan.selectedNodes.map((n) => n.alias).join('+');
    const mergeLabel =
      sanitizeTrajectoryText(opts.label, 160) || `多节点合并 (${aliasesSummary})`;
    const mergeSummary = sanitizeTrajectoryText(
      `多节点融合（${aliasesSummary}）：Layer1 组装 ${rec.plan.layerCounts.fileAssembly} 项，Layer2 确定性合并 ${rec.plan.layerCounts.structuredDeterministic} 项，Layer3 语义合入 ${rec.plan.layerCounts.agentSemanticSlot} 项` +
        (rec.plan.instruction ? `｜指令：${rec.plan.instruction}` : ''),
      400,
    );

    // Persist bundle manifest so startup crash reconciliation can verify & backfill idempotently!
    const bundleManifest: InternalBundleManifest = {
      version: 1,
      mergeId,
      txId,
      targetGrantId: rec.plan.targetGrantId,
      targetMountName: rec.plan.targetMountName,
      targetBranchId: rec.plan.targetBranchId,
      targetHostPath: rec.targetHostPath,
      mergeParentNodeIds,
      label: mergeLabel,
      mergeSummary,
      decisionId,
      ...(rec.plan.agentMergeSlot?.slotId ? { slotId: rec.plan.agentMergeSlot.slotId } : {}),
      entries: preparedItems.map((p) => ({
        relativePath: p.relativePath,
        layer: p.layer,
        action: p.action,
        ...(p.expectedSha256 ? { expectedSha256: p.expectedSha256 } : {}),
        ...(p.size !== undefined ? { size: p.size } : {}),
      })),
      baselineTargetDigests: expectedOldEntries,
    };
    const manifestPath = path.join(finalBundleDir, 'bundle-manifest.json');
    writeFileAtomicSync(
      manifestPath,
      Buffer.from(`${JSON.stringify(bundleManifest, null, 2)}\n`, 'utf8'),
      { mode: 0o600, privateDirCheck: true },
    );

    // Build selectedObjects for operation log audit
    const selectedObjects: OperationSelectedObjectRef[] = [];
    for (const fp of selectedPlans) {
      if (fp.xlsxCellPlans && fp.xlsxCellPlans.length > 0) {
        const byObj = new Map<string, { visitId: string; companyId: string; fields: Set<string> }>();
        for (const c of fp.xlsxCellPlans) {
          const k = `${c.visitId}\u0000${c.companyId}`;
          let entry = byObj.get(k);
          if (!entry) {
            entry = { visitId: c.visitId, companyId: c.companyId, fields: new Set() };
            byObj.set(k, entry);
          }
          entry.fields.add(c.field);
        }
        for (const entry of byObj.values()) {
          selectedObjects.push({
            visitId: entry.visitId,
            companyId: entry.companyId,
            fields: Array.from(entry.fields),
          });
        }
      }
    }

    const approvedAt = opts.approvedAt ?? this.now();

    // 8. Guardrail 1: Persist durable intent (`kind: 'candidate_publish'`) BEFORE mutating a single target byte!
    operationLog.recordIntent({
      txId,
      kind: 'candidate_publish',
      sourceRef: `multi-node-merge:${mergeId}:${mergeParentNodeIds.join(',')}`,
      targetRef: rec.targetHostPath,
      baselineDigest: rec.baselineTargetDirDigest,
      ...(selectedObjects.length > 0 ? { selectedObjects } : {}),
      expectedWorkspaceRevision: opts.expectedWorkspaceRevision,
      expectedGrantGeneration: opts.approvalGrantGeneration,
      oldValueDigest: oldAffectedDigest,
      candidateValueDigest: candidateAffectedDigest,
      candidatePath: finalBundleDir,
      decisionRef: decisionId,
      viewsToBackfill: ['process_tree', 'human_decisions'],
      evidence: `bundleKind=multi_node_merge_dir bundleManifestVersion=1 mergeId=${mergeId} approvedAt=${approvedAt} parents=${mergeParentNodeIds.join(',')} files=${preparedItems.length}`,
    });

    opts.crashHook?.('after_intent_saved');
    opts.beforePrePublishRecheck?.();

    // 9. Pre-Publish Recheck immediately before atomic write: grant + live target digest + dependency digest + live decisions
    const finalGrant = verifyGrant();
    if (!finalGrant.valid) {
      operationLog.markCancelled(
        txId,
        `Grant invalidated during pre-publish recheck: ${finalGrant.reason ?? 'invalid grant'}`,
      );
      return {
        status: 'rejected_grant_invalid',
        txId,
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: `发布前复核授权失效，已取消写入：${finalGrant.reason ?? 'invalid grant'}`,
      };
    }

    const liveAtPublish = computeAffectedFilesLiveDigest(rec.targetHostPath, affectedRelPaths);
    if (liveAtPublish.digest !== oldAffectedDigest) {
      operationLog.markCancelled(
        txId,
        `Target workspace drifted right before publish (expected ${oldAffectedDigest}, observed ${liveAtPublish.digest})`,
      );
      return {
        status: 'rejected_stale_target',
        txId,
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason: '发布前复核发现目标工作目录发生并发变更，已作废本次批准并取消写入',
      };
    }

    if (opts.ignoreDependencyDrift !== true) {
      const driftedAtPublish = detectDependencyDigestDrifts(
        rec.targetHostPath,
        expectedDependencyDigests,
        affectedRelSet,
      );
      if (driftedAtPublish.length > 0) {
        const reason = `发布前复核发现关联工作区上下文文件已变动（${driftedAtPublish.join('、')}），已作废本次审批并取消写入`;
        operationLog.markCancelled(
          txId,
          `Workspace dependency files drifted right before publish: ${driftedAtPublish.join(', ')}`,
        );
        this.invalidatePlanApproval(rec, {
          reason,
          clearFrozenCandidate: selectedLayer3.length > 0,
          downgradeSlotStatus: selectedLayer3.length > 0,
        });
        this.recomputePlanSummaryStatus(rec.plan);
        this.persistRegistry();
        return {
          status: 'rejected_dependency_drifted',
          txId,
          mergeParentNodeIds,
          appliedFiles: [],
          readbackVerified: false,
          decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
          plan: clonePlanForHost(rec.plan),
          reason,
        };
      }
    }

    const decisionCheckAtPublish = checkActiveDecisionsLive();
    if (decisionCheckAtPublish.drifted) {
      const reason = decisionCheckAtPublish.reason!;
      operationLog.markCancelled(txId, `Active human decisions drifted right before publish`);
      this.invalidatePlanApproval(rec, {
        reason,
        clearFrozenCandidate: selectedLayer3.length > 0,
        downgradeSlotStatus: selectedLayer3.length > 0,
      });
      this.recomputePlanSummaryStatus(rec.plan);
      this.persistRegistry();
      return {
        status: 'rejected_approval_stale',
        txId,
        mergeParentNodeIds,
        appliedFiles: [],
        readbackVerified: false,
        decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
        plan: clonePlanForHost(rec.plan),
        reason,
      };
    }

    // 10. Atomic Publish into target workspace
    operationLog.markPublishing(txId);
    for (const item of preparedItems) {
      const targetAbs = assertNoSymlinkPathInsideRoot(rec.targetHostPath, item.relativePath);
      if (item.action === 'write') {
        ensureSafeParentDirsInsideRoot(rec.targetHostPath, item.relativePath, 0o755);
        let fileMode = 0o644;
        try {
          const existingSt = fs.lstatSync(targetAbs);
          if (existingSt.isFile()) {
            fileMode = (existingSt.mode & 0o777) || 0o644;
          }
        } catch {
          // New file uses 0o644
        }
        writeFileAtomicSync(targetAbs, item.bytes!, {
          mode: fileMode,
          privateDirCheck: false,
        });
      } else {
        try {
          const st = fs.lstatSync(targetAbs);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new MultiNodeMergeError(
              'SECURITY_VIOLATION',
              `Refusing to delete symlink or non-file target: ${item.relativePath}`,
            );
          }
          fs.unlinkSync(targetAbs);
          fsyncDirectoryBestEffort(path.dirname(targetAbs));
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
      }
    }

    // 11. Mandatory Independent Read-Back Verification (SHA-256 + XLSX cell verification)
    const readbackAfterPublish = computeAffectedFilesLiveDigest(
      rec.targetHostPath,
      affectedRelPaths,
    );
    if (readbackAfterPublish.digest !== candidateAffectedDigest) {
      operationLog.markIndeterminateLocked(
        txId,
        `Post-publish read-back digest mismatch (expected ${candidateAffectedDigest}, got ${readbackAfterPublish.digest})`,
      );
      throw new MultiNodeMergeError(
        'READBACK_VERIFICATION_FAILED',
        `Multi-node merge read-back digest mismatch after publish`,
      );
    }

    for (const item of preparedItems) {
      const targetAbs = assertNoSymlinkPathInsideRoot(rec.targetHostPath, item.relativePath);
      if (item.action === 'write') {
        const actual = sha256RegularFileNoFollow(targetAbs);
        if (actual.sha256 !== item.expectedSha256) {
          operationLog.markIndeterminateLocked(
            txId,
            `Read-back SHA-256 mismatch for "${item.relativePath}"`,
          );
          throw new MultiNodeMergeError(
            'READBACK_VERIFICATION_FAILED',
            `Read-back SHA-256 mismatch for "${item.relativePath}"`,
          );
        }
        if (item.sourceXlsxFilePlan?.xlsxCellPlans) {
          this.verifyPublishedWorkbookCells(
            targetAbs,
            item.sourceXlsxFilePlan.xlsxCellPlans,
            rec.spreadsheetMapping,
            operationLog,
            txId,
          );
        }
      } else {
        let stillExists = true;
        try {
          fs.lstatSync(targetAbs);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            stillExists = false;
          }
        }
        if (stillExists) {
          operationLog.markIndeterminateLocked(
            txId,
            `Deleted file "${item.relativePath}" still exists on read-back`,
          );
          throw new MultiNodeMergeError(
            'READBACK_VERIFICATION_FAILED',
            `Read-back verification failed: "${item.relativePath}" still present after deletion`,
          );
        }
      }
    }

    operationLog.markPublished(
      txId,
      `bundleKind=multi_node_merge_dir bundleManifestVersion=1 mergeId=${mergeId} readbackVerified=true digest=${readbackAfterPublish.digest} files=${preparedItems.length}`,
    );

    opts.crashHook?.('after_publish_before_tree');

    // 12. Seal post-commit snapshot & record true multi-parent DAG merge node in ProcessTreeStore
    let committedNodeId: string | undefined;
    const commitTs = this.now();
    if (this.processTree) {
      const checkpoint = await this.capturePostCommitCheckpoint(
        rec,
        mergeLabel,
        preparedItems.length,
        commitTs,
      );
      const mergeAgent = opts.agent ?? rec.plan.agentMergeSlot?.submittedBy;
      const targetBranchObj = this.processTree.getBranch(rec.plan.targetBranchId);
      const resolvedBranchId =
        targetBranchObj && targetBranchObj.status !== 'archived'
          ? targetBranchObj.branchId
          : this.processTree.getPositions().liveBranchId;
      const allParentsExist =
        mergeParentNodeIds.length > 0 &&
        mergeParentNodeIds.every((pid) =>
          Boolean(this.processTree!.getNode(pid, { includeThumbnail: false })),
        );
      const commitNote = opts.reason
        ? `${opts.reason} [txId=${txId} mergeId=${mergeId}]`
        : `txId=${txId} mergeId=${mergeId}`;

      if (allParentsExist && this.processTree.recordMergeNode) {
        const mergedNode = this.processTree.recordMergeNode({
          targetBranchId: resolvedBranchId,
          mergeParentNodeIds,
          ...(checkpoint ? { checkpoint } : {}),
          mergeSummary,
          label: mergeLabel,
          note: commitNote,
          ...(rec.plan.agentMergeSlot?.slotId ? { slotId: rec.plan.agentMergeSlot.slotId } : {}),
          humanVerified: true,
          ...(mergeAgent ? { agent: mergeAgent } : {}),
          timestamp: commitTs,
        });
        committedNodeId = mergedNode.nodeId;
      } else if (this.processTree.recordHostActionNode) {
        const mergedNode = this.processTree.recordHostActionNode({
          branchId: resolvedBranchId,
          nodeRole: 'merge_commit',
          trigger: 'merge',
          label: mergeLabel,
          mergeSummary,
          note: commitNote,
          ...(rec.plan.agentMergeSlot?.slotId ? { slotId: rec.plan.agentMergeSlot.slotId } : {}),
          ...(checkpoint ? { checkpoint } : {}),
          humanVerified: true,
          ...(mergeAgent ? { agent: mergeAgent } : {}),
          changedFileCount: preparedItems.length,
          timestamp: commitTs,
        });
        committedNodeId = mergedNode.nodeId;
      } else if (this.processTree.recordSealedCheckpoint && checkpoint) {
        const mergedNode = this.processTree.recordSealedCheckpoint(checkpoint, {
          branchId: resolvedBranchId,
          note: commitNote,
          ...(mergeAgent ? { agent: mergeAgent } : {}),
        });
        committedNodeId = mergedNode.nodeId;
      }
      operationLog.markViewBackfilled(txId, 'process_tree');
    } else if (!opts.deferViewBackfill) {
      operationLog.markViewBackfilled(txId, 'process_tree');
    }

    opts.crashHook?.('after_publish_before_decision');

    // 13. Record confirmed human decision in HumanDecisionStore
    let recordedDecisionId: string | undefined;
    if (this.humanDecisions?.recordDecision && opts.recordHumanDecision !== false) {
      const savedDec = this.humanDecisions.recordDecision({
        decisionId,
        source: 'human_cherrypick',
        provenance: 'human_verified',
        status: 'confirmed',
        scope: rec.plan.taskId ? 'this_task' : 'this_branch',
        branchId: rec.plan.targetBranchId,
        ...(rec.plan.taskId ? { taskId: rec.plan.taskId } : {}),
        ...(committedNodeId ? { anchorNodeId: committedNodeId } : {}),
        ...(opts.expectedWorkspaceRevision !== undefined
          ? { workspaceRevision: opts.expectedWorkspaceRevision }
          : {}),
        objectId: `merge:${mergeId}`,
        targetObject: affectedRelPaths.slice(0, 3).join(', '),
        summary: mergeSummary,
        reason:
          sanitizeTrajectoryText(opts.reason, 400) ||
          `人工确认多节点合并（parents=${mergeParentNodeIds.join(',')}）`,
        evidence: `multi_node_merge txId=${txId} mergeId=${mergeId} digest=${readbackAfterPublish.digest.slice(0, 16)}`,
      });
      recordedDecisionId = savedDec.decisionId;
      operationLog.markViewBackfilled(txId, 'human_decisions');
    } else if (!opts.deferViewBackfill) {
      operationLog.markViewBackfilled(txId, 'human_decisions');
    }

    opts.crashHook?.('after_tree_before_reconcile');

    // 14. Reconcile operation log, release Layer 3 merge slot, and persist final plan
    if (!opts.deferViewBackfill) {
      operationLog.markReconciled(
        txId,
        `bundleKind=multi_node_merge_dir bundleManifestVersion=1 mergeId=${mergeId} committedNodeId=${committedNodeId ?? 'none'}`,
      );
    }

    this.releaseAgentMergeSlotResources(rec, 'committed');
    // Consume single-use approvalToken & clear staleReasons upon successful commit (Stage 7.3 P0-1)
    delete rec.plan.approvalToken;
    delete rec.plan.staleReasons;
    delete rec.frozenCandidateBundle;
    rec.plan.status = 'committed';
    if (committedNodeId) rec.plan.committedNodeId = committedNodeId;
    rec.plan.committedTxId = txId;
    if (rec.plan.agentMergeSlot) {
      delete rec.plan.agentMergeSlot.approvalToken;
      rec.plan.agentMergeSlot.status = 'committed';
      rec.plan.agentMergeSlot.updatedAt = this.now();
    }
    rec.plan.updatedAt = this.now();
    this.persistRegistry();

    return {
      status: 'committed',
      txId,
      ...(committedNodeId ? { committedNodeId } : {}),
      mergeParentNodeIds,
      mergedTargetDigest: readbackAfterPublish.digest,
      appliedFiles: preparedItems.map((p) => ({
        relativePath: p.relativePath,
        layer: p.layer,
        action: p.action,
        ...(p.expectedSha256 ? { sha256: p.expectedSha256 } : {}),
      })),
      readbackVerified: true,
      ...(recordedDecisionId ? { decisionId: recordedDecisionId } : {}),
      decisionConflicts: rec.plan.decisionConflicts.map((c) => ({ ...c })),
      plan: clonePlanForHost(rec.plan),
    };
  }

  private verifyPublishedWorkbookCells(
    targetAbs: string,
    cellPlans: readonly FieldMergeItemPlan[],
    mapping: TemplateColumnMapping | undefined,
    operationLog: HostOperationLogPort,
    txId: string,
  ): void {
    let parsed = this.spreadsheetAdapter.parseWorkbook(targetAbs, {
      ...(mapping ? { mapping } : {}),
    });
    if (parsed.status !== 'ok' && !mapping) {
      parsed = this.spreadsheetAdapter.parseWorkbook(targetAbs, {
        mapping: DEFAULT_VISIT_TEMPLATE_V2,
      });
    }
    if (parsed.status !== 'ok') {
      operationLog.markIndeterminateLocked(
        txId,
        `Published workbook read-back returned needs_identification: ${parsed.reasons.join(', ')}`,
      );
      throw new MultiNodeMergeError(
        'READBACK_VERIFICATION_FAILED',
        `Published workbook read-back returned needs_identification`,
      );
    }
    const rowById = new Map<string, SpreadsheetRow>();
    for (const r of parsed.rows) {
      rowById.set(`${r.visitId}\u0000${r.companyId}`, r);
    }
    for (const item of cellPlans) {
      if (item.chosenValue === undefined) continue;
      const row = rowById.get(`${item.visitId}\u0000${item.companyId}`);
      const actual = row?.fields[item.field] ?? '';
      if (!row || actual !== item.chosenValue) {
        operationLog.markIndeterminateLocked(
          txId,
          `Published workbook cell mismatch at ${item.visitId}/${item.companyId}.${item.field}: expected "${item.chosenValue}", got "${actual}"`,
        );
        throw new MultiNodeMergeError(
          'READBACK_VERIFICATION_FAILED',
          `Published workbook cell mismatch at ${item.visitId}/${item.companyId}.${item.field}`,
        );
      }
    }
  }

  private async capturePostCommitCheckpoint(
    rec: StoredMergeRecord,
    label: string,
    changedFileCount: number,
    timestamp: number,
  ): Promise<VmTimelineCheckpoint | undefined> {
    if (!this.timeMachine) return undefined;
    const grant: SharedFolderGrant = this.resolveGrant?.(rec.plan.targetGrantId) ?? {
      id: rec.plan.targetGrantId,
      hostPath: rec.targetHostPath,
      mountName: rec.targetMountName,
      mode: 'rw',
      enabled: true,
      addedAt: rec.plan.createdAt,
    };
    const protectedByGrant = this.processTree?.getProtectedSnapshotIdsByGrant?.();
    const protectedIds = protectedByGrant?.get(grant.id) ?? [];
    const snap = await this.timeMachine.createSnapshot(grant, label, {
      protectedSnapshotIds: protectedIds,
    });
    const headNode = this.processTree?.getNode(rec.plan.targetHeadNodeId, {
      includeThumbnail: false,
    });
    const nextSeq = (headNode?.seq ?? 0) + 1;
    return {
      checkpointId: `cp_mmerge_${rec.plan.mergeId}`,
      seq: nextSeq,
      timestamp,
      label,
      trigger: 'manual',
      sharedFolderSnapshots: [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: buildGuestMountPath(grant.mountName),
          snapshotId: snap.snapshotId,
          fileCount: snap.fileCount,
          method: snap.method,
        },
      ],
      changedFileCount,
    };
  }

  private releaseAgentMergeSlotResources(
    rec: StoredMergeRecord,
    finalStatus: 'committed' | 'cancelled',
  ): void {
    const slot = rec.plan.agentMergeSlot;
    if (slot && this.mountTable) {
      this.mountTable.unregisterSlot(slot.slotId);
    }
    if (rec.slotHostPaths) {
      removeStagingSubtreeSafe(rec.slotHostPaths.slotRootDir);
      if (finalStatus === 'committed' || finalStatus === 'cancelled') {
        delete rec.slotHostPaths;
      }
    }
    if (rec.frozenCandidateBundle?.candidateDir) {
      removeStagingSubtreeSafe(rec.frozenCandidateBundle.candidateDir);
    }
    if (finalStatus === 'committed' || finalStatus === 'cancelled') {
      const mergeStagingRoot =
        rec.plan.privateStagingDir ?? path.join(this.stagingDir, rec.plan.mergeId);
      removeStagingSubtreeSafe(path.join(mergeStagingRoot, 'verified-candidates'));
      delete rec.frozenCandidateBundle;
    }
  }

  private requireMutableRecord(mergeId: string): StoredMergeRecord {
    const rec = this.records.get(mergeId);
    if (!rec) {
      throw new MultiNodeMergeError('PLAN_NOT_FOUND', `Merge plan "${mergeId}" not found`);
    }
    if (rec.plan.status === 'committed' || rec.plan.status === 'cancelled') {
      throw new MultiNodeMergeError(
        'INVALID_STATE',
        `Merge plan "${mergeId}" is in terminal status "${rec.plan.status}"`,
      );
    }
    return rec;
  }
}

// ---------------------------------------------------------------------------
// 5. Unified Startup Crash-Recovery Helpers for DurableOperationLog (Stage 7.3 P0-3)
// ---------------------------------------------------------------------------

export interface CreateMultiNodeMergeStartupVerifierOptions {
  processTree?: MultiNodeProcessTreePort & { listNodes?: () => ProcessTreeNode[] };
  timeMachine?: MultiNodeTimeMachinePort | ApfsFolderTimeMachine;
  humanDecisions?: MultiNodeHumanDecisionPort;
  mountTable?: MultiNodeMountTablePort;
  resolveGrant?: (grantId: string) => SharedFolderGrant | null | undefined;
}

export interface ReconcileMultiNodeMergeRecoveryOptions
  extends CreateMultiNodeMergeStartupVerifierOptions {
  operationLog: Pick<DurableOperationLog, 'reconcileOnStartup'>;
}

const MULTI_NODE_BUNDLE_MANIFEST_FILENAMES = ['bundle-manifest.json', 'manifest.json'] as const;

/**
 * Classifies whether a `DurableOperationLog` intent belongs to a Stage 7 multi-node directory
 * merge bundle (`candidate_publish` with `sourceRef: 'multi-node-merge:...'`, explicit
 * `bundleKind=multi_node_merge_dir` evidence tag, or directory `candidatePath` containing
 * `bundle-manifest.json` / `manifest.json`).
 */
export function isMultiNodeMergeIntent(intent: OperationIntentRecord): boolean {
  if (!intent || intent.kind !== 'candidate_publish') return false;
  if (typeof intent.sourceRef === 'string' && intent.sourceRef.startsWith('multi-node-merge:')) {
    return true;
  }
  if (
    typeof intent.evidence === 'string' &&
    intent.evidence.includes('bundleKind=multi_node_merge_dir')
  ) {
    return true;
  }
  if (intent.candidatePath) {
    try {
      const st = fs.lstatSync(intent.candidatePath);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        for (const fileName of MULTI_NODE_BUNDLE_MANIFEST_FILENAMES) {
          const mp = path.join(intent.candidatePath, fileName);
          try {
            const mst = fs.lstatSync(mp);
            if (!mst.isSymbolicLink() && mst.isFile()) return true;
          } catch {
            // try next candidate filename
          }
        }
      }
    } catch {
      // ignore missing/unreadable path
    }
  }
  return false;
}

function readMultiNodeMergeBundleManifest(
  intent: OperationIntentRecord,
): InternalBundleManifest | null {
  if (!intent.candidatePath) return null;
  for (const fileName of MULTI_NODE_BUNDLE_MANIFEST_FILENAMES) {
    const manifestPath = path.join(intent.candidatePath, fileName);
    try {
      const st = fs.lstatSync(manifestPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<InternalBundleManifest>;
      if (!parsed || !Array.isArray(parsed.entries)) continue;
      const targetHostPath =
        typeof parsed.targetHostPath === 'string' && parsed.targetHostPath.trim().length > 0
          ? parsed.targetHostPath
          : intent.targetRef;
      if (!targetHostPath) continue;
      return {
        version: 1,
        mergeId: parsed.mergeId || intent.txId,
        txId: parsed.txId || intent.txId,
        targetGrantId: parsed.targetGrantId || 'grant_default',
        targetMountName: parsed.targetMountName || parsed.targetGrantId || 'workspace',
        targetBranchId: parsed.targetBranchId || 'br_main',
        targetHostPath,
        mergeParentNodeIds: Array.isArray(parsed.mergeParentNodeIds)
          ? parsed.mergeParentNodeIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
          : [],
        label: parsed.label || '多节点合并',
        mergeSummary: parsed.mergeSummary || '多节点合并（启动对账恢复）',
        decisionId: parsed.decisionId || intent.decisionRef || `dec_mmerge_${intent.txId.slice(-12)}`,
        ...(parsed.slotId ? { slotId: parsed.slotId } : {}),
        entries: parsed.entries,
        baselineTargetDigests: parsed.baselineTargetDigests ?? {},
      };
    } catch {
      // try next filename
    }
  }
  return null;
}

function findExistingBackfilledTreeNode(
  processTree: MultiNodeProcessTreePort & { listNodes?: () => ProcessTreeNode[] },
  intent: OperationIntentRecord,
  manifest: InternalBundleManifest,
): ProcessTreeNode | undefined {
  const nodes = processTree.listNodes?.();
  if (!nodes || nodes.length === 0) return undefined;
  const expectedCpId = `cp_mmerge_${manifest.mergeId}`;
  const txTag = `txId=${intent.txId}`;
  const mergeTag = `mergeId=${manifest.mergeId}`;
  return nodes.find(
    (n) =>
      n.checkpointId === expectedCpId ||
      (typeof n.note === 'string' && (n.note.includes(txTag) || n.note.includes(mergeTag))),
  );
}

/**
 * Verifies a single unsettled multi-node merge intent against the live target directory
 * (supports `bundle-manifest.json` + `manifest.json`, idempotent `alreadyBackfilledViews`
 * detection by both `checkpointId` and `txId=`/`mergeId=` tags).
 */
export function verifyMultiNodeMergeIntent(
  intent: OperationIntentRecord,
  opts: CreateMultiNodeMergeStartupVerifierOptions,
): OperationVerificationCheck {
  const manifest = readMultiNodeMergeBundleManifest(intent);
  if (!manifest) {
    return {
      effect: 'indeterminate',
      reason: `Multi-node merge bundle manifest missing at "${intent.candidatePath ?? 'none'}"`,
      preservedCandidatePath: intent.candidatePath,
    };
  }

  const relPaths = manifest.entries.map((e) => e.relativePath);
  const live = computeAffectedFilesLiveDigest(manifest.targetHostPath, relPaths);

  const alreadyBackfilled: OperationViewBackfillTarget[] = [];
  if (opts.processTree) {
    if (findExistingBackfilledTreeNode(opts.processTree, intent, manifest)) {
      alreadyBackfilled.push('process_tree');
    }
  }
  if (opts.humanDecisions?.getDecision) {
    const decisionKey = intent.decisionRef ?? manifest.decisionId;
    if (decisionKey && opts.humanDecisions.getDecision(decisionKey)) {
      alreadyBackfilled.push('human_decisions');
    }
  }

  if (intent.oldValueDigest && live.digest === intent.oldValueDigest) {
    return {
      effect: 'not_executed',
      observedTargetDigest: live.digest,
      reason: 'Live target files match pre-merge baseline digest; merge publish did not execute',
    };
  }
  if (intent.candidateValueDigest && live.digest === intent.candidateValueDigest) {
    return {
      effect: 'executed',
      observedTargetDigest: live.digest,
      alreadyBackfilledViews: alreadyBackfilled,
      reason: 'Live target files match merged candidate digest; merge publish completed',
    };
  }

  return {
    effect: 'concurrent_edit',
    observedTargetDigest: live.digest,
    preservedCandidatePath: intent.candidatePath,
    reason:
      'Live target files match neither pre-merge baseline nor merged candidate (concurrent edit); locking target without rollback',
  };
}

/**
 * Idempotently backfills `process_tree` and `human_decisions` views for a proven-executed
 * multi-node merge intent during startup reconciliation:
 * - Retires any lingering Layer 3 `slotId` from `mountTable`.
 * - Resolves `targetBranchId` with fallback to `liveBranchId` if missing/archived.
 * - Uses `recordMergeNode` when all `mergeParentNodeIds` exist in `processTree`; falls back to
 *   `recordHostActionNode` (`nodeRole: 'merge_commit', trigger: 'merge'`) when reconciling into
 *   a standalone/synthetic `ProcessTreeStore` that does not contain those parent nodes (preventing
 *   `NODE_NOT_FOUND` -> false `indeterminate_locked`!).
 */
export async function backfillMultiNodeMergeView(
  intent: OperationIntentRecord,
  view: OperationViewBackfillTarget,
  opts: CreateMultiNodeMergeStartupVerifierOptions,
): Promise<{ backfilled: boolean; evidence?: string }> {
  const manifest = readMultiNodeMergeBundleManifest(intent);
  if (!manifest) {
    return { backfilled: false, evidence: 'bundle manifest missing' };
  }

  if (manifest.slotId && opts.mountTable) {
    opts.mountTable.unregisterSlot(manifest.slotId);
  }

  const resolveBranchId = (): string => {
    if (!opts.processTree) return manifest.targetBranchId;
    const branch = opts.processTree.getBranch(manifest.targetBranchId);
    if (branch && branch.status !== 'archived') {
      return branch.branchId;
    }
    return opts.processTree.getPositions().liveBranchId;
  };

  if (view === 'process_tree' && opts.processTree) {
    const existing = findExistingBackfilledTreeNode(opts.processTree, intent, manifest);
    if (existing) {
      return { backfilled: true, evidence: `already_exists:${existing.nodeId}` };
    }

    const expectedCpId = `cp_mmerge_${manifest.mergeId}`;
    let checkpoint: VmTimelineCheckpoint | undefined;
    if (opts.timeMachine) {
      const grant: SharedFolderGrant = opts.resolveGrant?.(manifest.targetGrantId) ?? {
        id: manifest.targetGrantId,
        hostPath: manifest.targetHostPath,
        mountName: manifest.targetMountName,
        mode: 'rw',
        enabled: true,
        addedAt: intent.createdAt,
      };
      const snap = await opts.timeMachine.createSnapshot(grant, manifest.label);
      checkpoint = {
        checkpointId: expectedCpId,
        seq: 1,
        timestamp: Date.now(),
        label: manifest.label,
        trigger: 'manual',
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: buildGuestMountPath(grant.mountName),
            snapshotId: snap.snapshotId,
            fileCount: snap.fileCount,
            method: snap.method,
          },
        ],
        changedFileCount: manifest.entries.length,
      };
    }

    const resolvedBranchId = resolveBranchId();
    const reconcileNote = `startup_reconcile txId=${intent.txId} mergeId=${manifest.mergeId}`;
    const allParentsExist =
      manifest.mergeParentNodeIds.length > 0 &&
      manifest.mergeParentNodeIds.every((pid) =>
        Boolean(opts.processTree!.getNode(pid, { includeThumbnail: false })),
      );

    if (allParentsExist && opts.processTree.recordMergeNode) {
      const node = opts.processTree.recordMergeNode({
        targetBranchId: resolvedBranchId,
        mergeParentNodeIds: manifest.mergeParentNodeIds,
        ...(checkpoint ? { checkpoint } : {}),
        mergeSummary: manifest.mergeSummary,
        label: manifest.label,
        note: reconcileNote,
        ...(manifest.slotId ? { slotId: manifest.slotId } : {}),
        humanVerified: true,
      });
      return { backfilled: true, evidence: `backfilled_node:${node.nodeId}` };
    }

    if (opts.processTree.recordHostActionNode) {
      const node = opts.processTree.recordHostActionNode({
        branchId: resolvedBranchId,
        nodeRole: 'merge_commit',
        trigger: 'merge',
        label: manifest.label,
        mergeSummary: manifest.mergeSummary,
        note: reconcileNote,
        ...(manifest.slotId ? { slotId: manifest.slotId } : {}),
        ...(checkpoint ? { checkpoint } : {}),
        humanVerified: true,
        changedFileCount: manifest.entries.length,
      });
      return { backfilled: true, evidence: `backfilled_host_merge_node:${node.nodeId}` };
    }

    if (opts.processTree.recordSealedCheckpoint && checkpoint) {
      const node = opts.processTree.recordSealedCheckpoint(checkpoint, {
        branchId: resolvedBranchId,
        note: reconcileNote,
      });
      return { backfilled: true, evidence: `backfilled_checkpoint_node:${node.nodeId}` };
    }
  }

  if (view === 'human_decisions' && opts.humanDecisions?.recordDecision) {
    const decisionId = manifest.decisionId || intent.decisionRef || `dec_mmerge_${intent.txId.slice(-12)}`;
    const existing = opts.humanDecisions.getDecision?.(decisionId);
    if (existing) {
      return { backfilled: true, evidence: `already_exists:${existing.decisionId}` };
    }
    const saved = opts.humanDecisions.recordDecision({
      decisionId,
      source: 'human_cherrypick',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_branch',
      branchId: resolveBranchId(),
      objectId: `merge:${manifest.mergeId}`,
      summary: manifest.mergeSummary,
      reason: `启动恢复自动幂等补齐多节点合并记录（txId=${intent.txId}）`,
      evidence: `startup_reconcile txId=${intent.txId} mergeId=${manifest.mergeId}`,
    });
    return { backfilled: true, evidence: `backfilled_decision:${saved.decisionId}` };
  }

  return { backfilled: true };
}

/**
 * Builds an idempotent `OperationStartupVerifier` compatible with
 * `DurableOperationLog.reconcileOnStartup(...)` for Stage 7 multi-node merge intents.
 */
export function createMultiNodeMergeStartupVerifier(
  opts: CreateMultiNodeMergeStartupVerifierOptions,
): OperationStartupVerifier {
  return {
    verifyIntent(intent: OperationIntentRecord): OperationVerificationCheck {
      return verifyMultiNodeMergeIntent(intent, opts);
    },

    async backfillView(
      intent: OperationIntentRecord,
      view: OperationViewBackfillTarget,
    ): Promise<{ backfilled: boolean; evidence?: string }> {
      return backfillMultiNodeMergeView(intent, view, opts);
    },
  };
}

/**
 * Convenience entry point to run full startup crash reconciliation for multi-node merge intents
 * against a `DurableOperationLog` using the unified Stage 7.3 bundle verifier & backfill handler.
 */
export async function reconcileMultiNodeMergeRecovery(
  opts: ReconcileMultiNodeMergeRecoveryOptions,
): Promise<OperationReconcileReport> {
  const verifier = createMultiNodeMergeStartupVerifier(opts);
  return opts.operationLog.reconcileOnStartup(verifier);
}
