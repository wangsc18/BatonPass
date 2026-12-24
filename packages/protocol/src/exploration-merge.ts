/**
 * Stage 7 protocol contracts for:
 * 1. Unified generation-monotonic VirtioFS Desired Mount Table (Codex REVIEW.md §1 P0 guardrails)
 * 2. Multi-Node / Multi-Harness Parallel Exploration Slots (APFS CoW isolated slots + scoped leases)
 * 3. Three-Layer Natural-Language Multi-Node Merge (File Assembly, Structured Deterministic, Agent Semantic Slot)
 *
 * Strictly zero external runtime dependencies and strictly zero expansion of the
 * external 15-tool Host MCP surface.
 */

import type { AgentSessionIdentity } from './vm-agent.js';
import type { FieldMergeDecisionConflict, FieldMergeItemPlan } from './landing.js';

// ---------------------------------------------------------------------------
// 1. Unified Generation-Monotonic Mount Table (Codex §1 P0)
// ---------------------------------------------------------------------------

export type DesiredMountKind =
  | 'system_tools'
  | 'system_inbox'
  | 'user_share'
  | 'explore_slot'
  | 'merge_slot';

export interface DesiredMountEntry {
  /** Opaque short ASCII mount name exposed under `/Volumes/My Shared Files/<mountName>`. */
  mountName: string;
  /** Host-internal canonical directory path (strictly stripped before any Guest/MCP export). */
  hostPath: string;
  readOnly: boolean;
  kind: DesiredMountKind;
  /** Optional parent FolderGrant ID (for user_share / explore_slot / merge_slot provenance). */
  grantId?: string;
  /** Optional ProcessTreeBranch ID (for explore_slot). */
  branchId?: string;
  /** Optional opaque slot ID (never reused after release). */
  slotId?: string;
  /** Optional grant generation at the moment this entry was authorized. */
  grantGeneration?: number;
}

export interface DesiredMountTableSnapshot {
  mountGeneration: number;
  grantGeneration: number;
  entries: DesiredMountEntry[];
  updatedAt: number;
}

export interface DesiredMountPublicEntry {
  mountName: string;
  guestPath: string;
  readOnly: boolean;
  kind: DesiredMountKind;
  branchId?: string;
  slotId?: string;
}

// ---------------------------------------------------------------------------
// 2. Multi-Node / Multi-Harness Parallel Exploration Slots
// ---------------------------------------------------------------------------

export interface ExplorationPolicyConfig {
  /** Host-controlled toggle enabling Harness-initiated exploration forks. */
  enabled: boolean;
  /** Maximum active concurrent CoW branch slots mounted into the VM (default 4). */
  maxConcurrentSlots: number;
  /** Maximum exploration branches created per task before requiring fresh human approval (default 8). */
  maxBranchesPerTask: number;
  /** Default lease TTL for an exploration slot (ms, default 2 hours). */
  defaultSlotTtlMs: number;
  /** Allows multiple distinct CLI/file Harnesses to hold different slots simultaneously. */
  allowMultiHarnessParallel: boolean;
}

export type ExplorationSlotStatus = 'active' | 'sealed' | 'released' | 'revoked' | 'expired';

/** Public sanitized view of an exploration slot (strictly zero hostPath). */
export interface ExplorationSlotPublicView {
  slotId: string;
  slotLeaseId: string;
  mountName: string;
  guestPath: string;
  branchId: string;
  branchLabel: string;
  sourceGrantId: string;
  sourceMountName: string;
  baseNodeId: string;
  premise: string;
  assignedHarness?: AgentSessionIdentity;
  grantGeneration: number;
  mountGeneration: number;
  status: ExplorationSlotStatus;
  lastSealedNodeId?: string;
  changedFileCount: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  releaseReason?: string;
  /** Honest isolation disclaimer: protects against concurrent overwrites, NOT malicious same-VM snooping. */
  isolationNotice: string;
}

/** Host-internal persisted exploration slot record (stored 0o600 under ~/.batonpass/exploration-slots/). */
export interface ExplorationSlotRecord extends ExplorationSlotPublicView {
  version: 1;
  hostSlotDir: string;
  baselineSnapshotId: string;
  taskId?: string;
}

// ---------------------------------------------------------------------------
// 3. Three-Layer Natural-Language Multi-Node Merge
// ---------------------------------------------------------------------------

export type MultiNodeMergeLayer =
  | 'file_assembly'
  | 'structured_deterministic'
  | 'agent_semantic_slot';

export type MultiNodeFileAction =
  | 'take_from_node'
  | 'structured_merge'
  | 'agent_semantic_merge'
  | 'keep_base'
  | 'hold_conflict'
  | 'skip_unchanged';

export interface MultiNodeSelectedRef {
  /** Short UI badge letter (`A`, `B`, `C`, ...). */
  alias: string;
  nodeId: string;
  branchId: string;
  branchLabel: string;
  nodeLabel: string;
  premise?: string;
  harnessLabel?: string;
}

export interface ParsedMergeInstructionRule {
  rawClause: string;
  /** Matched node alias (`A`, `B`, ...) or nodeId, if resolved. */
  targetNodeId?: string;
  targetAlias?: string;
  /** Action polarity (`keep` / `take` vs `exclude`). */
  intent: 'prefer' | 'exclude' | 'note';
  /** Matched relative file paths or filename keywords, if any. */
  fileKeywords: string[];
  /** Matched structured field/section keywords, if any. */
  fieldKeywords: string[];
  confidence: 'exact' | 'keyword' | 'fallback';
}

export interface StructuredSectionMergeItem {
  sectionKey: string;
  kind: 'json_key' | 'markdown_heading' | 'xlsx_cell';
  baseValue: string;
  nodeValues: Record<string, string>;
  chosenNodeId?: string;
  chosenValue?: string;
  outcome: 'clean_apply' | 'hold_conflict' | 'skip_unchanged';
  reason?: string;
}

export interface MultiNodeFilePlanItem {
  relativePath: string;
  layer: MultiNodeMergeLayer;
  action: MultiNodeFileAction;
  /** Node IDs that modified this file relative to LCA base. */
  changedByNodeIds: string[];
  /** Selected winner node ID for Layer 1 take_from_node (or primary base for Layer 2/3). */
  chosenNodeId?: string;
  chosenAlias?: string;
  reason: string;
  /** Whether included in the upcoming commit (user can toggle checkboxes in UI!). */
  selected: boolean;
  /** Structured cell-level items when file is `.xlsx`. */
  xlsxCellPlans?: FieldMergeItemPlan[];
  /** Structured key/section items when file is `.json` or `.md`. */
  structuredSectionPlans?: StructuredSectionMergeItem[];
  conflictCount: number;
}

export type MultiNodeMergeMode = 'auto' | 'agent_semantic';

export interface VerifiedMergeSlotFileDiff {
  relativePath: string;
  status: 'added' | 'modified' | 'deleted' | 'unchanged';
  summary: string;
  /** Up to 6 sanitized concise preview lines for human review (strictly ZERO hostPath). */
  previewLines?: string[];
}

export type MultiNodeMergeStatus =
  | 'planned'
  | 'conflict_hold'
  | 'awaiting_agent_output'
  | 'agent_submitted_ready'
  | 'committed'
  | 'cancelled';

export interface AgentMergeStagingSlotPublicView {
  mergeId: string;
  slotId: string;
  mountName: string;
  guestRootPath: string;
  /** Alias (`base`, `A`, `B`, ...) -> read-only guest path inside the merge staging slot. */
  readOnlyInputPaths: Record<string, string>;
  /** Read-only Guest path to `inputs/MERGE_BRIEF.md` with human goal & consistency checklist. */
  mergeBriefGuestPath?: string;
  writableOutputGuestPath: string;
  instruction: string;
  mandatoryConstraints: string[];
  expectedRelativeFiles: string[];
  /** Concise ready-to-paste prompt for any Harness inside the VM (strictly ZERO hostPath). */
  handoffPrompt?: string;
  status: 'open' | 'agent_submitted' | 'verified_ready' | 'committed' | 'cancelled';
  submittedBy?: AgentSessionIdentity;
  submittedSummary?: string;
  verificationSummary?: string;
  /** Host-independently verified per-file diffs & sanitized previews from `output/`. */
  verifiedFileDiffs?: VerifiedMergeSlotFileDiff[];
  /** True total verified file diff count (never silently truncated to UI preview cap). */
  totalVerifiedDiffCount?: number;
  /** True when `output/` currently has zero effective file changes vs live target (Stage 7.3 P1-1). */
  noEffectiveChanges?: boolean;
  /** Single-use confirmation token bound to the frozen unmounted immutable candidate bundle (Stage 7.3 P0-1). */
  approvalToken?: string;
  /** SHA-256 digest of the frozen immutable candidate bundle (strictly ZERO hostPath). */
  frozenCandidateDigest?: string;
  /** Timestamp when the immutable candidate bundle was frozen & verified. */
  verifiedAt?: number;
  /** Active verified human decision IDs at verification time (detects post-verify retractions, Stage 7.3 P0-2). */
  verifiedActiveDecisionIds?: string[];
  /** SHA-256 digests of non-written workspace dependency files audited during verification (Stage 7.3 P1-1). */
  verifiedDependencyDigests?: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

export type MergeBaseResolutionMode = 'unique_lca' | 'ambiguous_lca' | 'disjoint_side_by_side';

export interface MultiNodeMergePlan {
  version: 1;
  mergeId: string;
  taskId?: string;
  /** Monotonic revision incremented on selection, conflict choice, verification, or invalidation (Stage 7.3). */
  planRevision?: number;
  /** `'auto'` runs Layer 1/2/3 hybrid; `'agent_semantic'` routes all changed files to Layer 3 Harness deep fusion. */
  mergeMode?: MultiNodeMergeMode;
  targetGrantId: string;
  targetMountName: string;
  targetBranchId: string;
  targetHeadNodeId: string;
  /** Lowest common ancestor sealed node across all selected nodes (null if disjoint root). */
  baseNodeId: string | null;
  /** Provenance/certainty of `baseNodeId` (Stage 7.3 §2D: ambiguous/disjoint surfaces side-by-side warning). */
  baseResolutionMode?: MergeBaseResolutionMode;
  selectedNodes: MultiNodeSelectedRef[];
  /** Human natural-language merge instruction (verbatim). */
  instruction: string;
  parsedRules: ParsedMergeInstructionRule[];
  filePlans: MultiNodeFilePlanItem[];
  decisionConflicts: FieldMergeDecisionConflict[];
  layerCounts: {
    fileAssembly: number;
    structuredDeterministic: number;
    agentSemanticSlot: number;
    conflicts: number;
  };
  requiresAgentSlot: boolean;
  agentMergeSlot?: AgentMergeStagingSlotPublicView;
  /** Single-use approval token bound to the currently reviewed candidate / Layer 1-2 staged manifest (Stage 7.3 P0-1). */
  approvalToken?: string;
  /** Non-written audited context/dependency file digests (Stage 7.3 P1-1). */
  dependencyDigests?: Record<string, string>;
  /** Human-readable invalidation notices (e.g. retracted decision or modified dependency file). */
  staleReasons?: string[];
  /** Host-internal private staging root (strictly stripped before Guest/MCP export). */
  privateStagingDir?: string;
  status: MultiNodeMergeStatus;
  committedNodeId?: string;
  committedTxId?: string;
  createdAt: number;
  updatedAt: number;
}
