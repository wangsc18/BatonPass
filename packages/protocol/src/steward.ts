/**
 * Stage 8A · Tree Steward Agent (Layer S0 Policy Kernel + Codex §4 Decision Impact Map
 * + Layer S1 Channel A Built-in Lightweight LLM Executor + Stage 9 Remote-Ready Ports).
 *
 * Strictly zero host-path fields and zero plaintext API keys in all public/persisted views.
 */

import type {
  AgentMergeStagingSlotPublicView,
  ExplorationSlotPublicView,
  MultiNodeMergePlan,
} from './exploration-merge.js';
import type { AgentSessionIdentity } from './vm-agent.js';

// ---------------------------------------------------------------------------
// 1. Layer S0 · Steward Policy, Per-Task Authorization & Audit
// ---------------------------------------------------------------------------

export type StewardExplorationApprovalMode = 'auto_isolated' | 'ask_human' | 'off';

export type StewardMergeExecutorMode = 'auto' | 'channel_a_llm' | 'channel_c_manual';

export type StewardLlmProviderKind = 'openai_compatible' | 'gemini';

export interface StewardLlmProviderPublicConfig {
  kind: StewardLlmProviderKind;
  /** Strictly `https://` or explicit loopback `http://127.0.0.1` / `http://localhost`. */
  baseUrl: string;
  model: string;
  /** Non-loopback endpoints require explicit human privacy consent before sending ANY file text. */
  externalDataConsentGranted: boolean;
  /** Derived host-side flag indicating whether an API key is safely stored (NEVER stores plaintext key). */
  hasApiKey: boolean;
  /** Per-interaction wall-clock budget in ms (default 45_000). */
  timeoutMs: number;
  /** Experimental single-file rewrite byte cap (default 32_768 = 32 KiB, Codex Q5). */
  maxSingleFileRewriteBytes: number;
  /** Total outbound input cap across all files (default 262_144 = 256 KiB). */
  maxTotalInputBytes: number;
}

export interface StewardPolicyConfig {
  version: 1;
  enabled: boolean;
  /**
   * Exploration approval mode:
   * - Upgrade preserves existing `'off'` setting (Codex Q1).
   * - `'ask_human'` requires explicit per-task scope confirmation before auto-approving slots.
   * - `'auto_isolated'` auto-approves CoW slots strictly within authorized task scope & hard budgets.
   */
  explorationApprovalMode: StewardExplorationApprovalMode;
  maxAutoCloneBytes: number;
  maxAutoCloneFiles: number;
  maxAutoApprovalsPerMinutePerHarness: number;
  autoPruneEmptyAbortedBranches: boolean;
  autoSealBeforeTtlExpiry: boolean;
  autoFoldBootBaselines: boolean;
  defaultMergeExecutor: StewardMergeExecutorMode;
  enableConsistencyAudit: boolean;
  /** Hard cap on total LLM calls per merge run (Fuse -> Audit -> Repair -> Re-Audit <= 4, Codex Q3). */
  maxModelCallsPerRun: number;
  /** Total interactive time budget in ms (default 45_000, Codex Q3). */
  totalRunBudgetMs: number;
  llmProvider?: StewardLlmProviderPublicConfig;
}

/**
 * Explicit human-approved task scope (Codex Q1): authorizes bounded CoW exploration for ONE task
 * (never grants write access to live files, never silently expands to new participants or exits).
 */
export interface StewardTaskScopeAuthorization {
  scopeId: string;
  taskId: string;
  grantId: string;
  baseNodeId: string;
  /** Allowed harness identifiers (empty = any identified guest harness inside this VM). */
  allowedHarnesses: string[];
  maxSlots: number;
  maxBranches: number;
  allowExternalLlm: boolean;
  grantGeneration: number;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
  revokeReason?: string;
}

export type StewardAuditOutcome =
  | 'approved'
  | 'denied'
  | 'degraded'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface StewardAuditEntry {
  seq: number;
  timestamp: number;
  action:
    | 'explore_approval'
    | 'task_scope_authorize'
    | 'task_scope_revoke'
    | 'tree_hygiene'
    | 'impact_analysis'
    | 'constraint_revision'
    | 'channel_a_run'
    | 'policy_update'
    | 'startup_reconcile';
  outcome: StewardAuditOutcome;
  taskId?: string;
  harness?: string;
  slotId?: string;
  mergeId?: string;
  summary: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// 2. Codex §4 · Decision Impact Propagation & Mid-Flight Revision
// ---------------------------------------------------------------------------

export type DecisionImpactStatus =
  | 'aligned'
  | 'needs_review'
  | 'contradiction'
  | 'preserved_unaffected'
  | 'unknown';

export type DecisionImpactEvidenceBasis =
  | 'deterministic_rule'
  | 'exact_quote'
  | 'model_suggestion';

export interface DecisionImpactItem {
  impactId: string;
  sourceKind: 'human_decision' | 'human_revision' | 'constraint_rule' | 'cross_file_audit';
  sourceId?: string;
  sourceSummary: string;
  relativePath: string;
  locationHint?: string;
  lineNumber?: number;
  /** Sanitized short excerpt from the affected file (strictly ZERO hostPath). */
  excerpt?: string;
  status: DecisionImpactStatus;
  evidenceBasis: DecisionImpactEvidenceBasis;
  explanation: string;
  /** Optional explicit human override text edited inline (e.g. "前后排结对讨论"). */
  humanResolutionText?: string;
}

export interface HumanConstraintRevision {
  revisionId: string;
  mergeId: string;
  /** Free-form constraint change (e.g. "场地改为固定排椅") or specific item resolution. */
  constraintText: string;
  /** Optional specific impactId or file/location the user edited inline. */
  targetImpactId?: string;
  targetRelativePath?: string;
  targetReplacementText?: string;
  createdAt: number;
}

export interface DecisionImpactMap {
  mergeId: string;
  planRevision: number;
  computedAt: number;
  /** Active human decisions & mid-flight revisions driving this impact analysis. */
  activeConstraints: Array<{
    id: string;
    kind: 'human_decision' | 'human_revision' | 'merge_instruction';
    summary: string;
  }>;
  items: DecisionImpactItem[];
  summary: {
    aligned: number;
    needsReview: number;
    contradiction: number;
    preservedUnaffected: number;
    unknown: number;
  };
  /** Clearly indicates whether semantic LLM audit ran or only deterministic rules ran (Codex Q3). */
  semanticAuditApplied: boolean;
  /** Honest disclosure of what was NOT audited (e.g. excluded files, no LLM configured). */
  coverageNote: string;
}

// ---------------------------------------------------------------------------
// 3. Layer S1 · Channel A Outbound Manifest & Run State
// ---------------------------------------------------------------------------

export type StewardOutboundExcludeReason =
  | 'sensitive_filename'
  | 'binary_file'
  | 'oversized_gt_32kib'
  | 'total_budget_exceeded'
  | 'user_unchecked';

export interface StewardChannelAOutboundFile {
  relativePath: string;
  /** Stable opaque file ID used in strict JSON schema (model never chooses raw filesystem paths). */
  fileId: string;
  included: boolean;
  excludedReason?: StewardOutboundExcludeReason;
  byteLength: number;
  sha256: string;
}

export interface StewardChannelAOutboundManifest {
  manifestId: string;
  mergeId: string;
  planRevision: number;
  providerKind: StewardLlmProviderKind;
  endpointHost: string;
  model: string;
  isLoopbackEndpoint: boolean;
  requiresExternalConsent: boolean;
  externalConsentGranted: boolean;
  files: StewardChannelAOutboundFile[];
  totalIncludedBytes: number;
  estimatedTokens: number;
  maxModelCalls: number;
  createdAt: number;
}

export type StewardRunStatus =
  | 'idle'
  | 'awaiting_consent'
  | 'fusing'
  | 'auditing'
  | 'repairing'
  | 'ready_for_confirm'
  | 'interrupted_after_restart'
  | 'cancelled'
  | 'failed';

export interface StewardChannelARunPublicView {
  runId: string;
  mergeId: string;
  planRevision: number;
  status: StewardRunStatus;
  executor: 'channel_a_llm' | 'channel_c_manual';
  providerLabel?: string;
  endpointHost?: string;
  model?: string;
  approvedRelativePaths: string[];
  excludedRelativePaths: string[];
  callCount: number;
  maxCalls: number;
  startedAt: number;
  updatedAt: number;
  firstDiffMs?: number;
  completedAt?: number;
  /** Honest summary of deterministic + model checks; model NEVER self-approves live commit. */
  summary?: string;
  error?: string;
  approvalToken?: string;
}

export interface StewardPublicSnapshot {
  policy: StewardPolicyConfig;
  activeTaskScopes: StewardTaskScopeAuthorization[];
  recentAudit: StewardAuditEntry[];
  activeRun: StewardChannelARunPublicView | null;
  activeImpactMap: DecisionImpactMap | null;
  activeRevisions: HumanConstraintRevision[];
}

// ---------------------------------------------------------------------------
// 4. Stage 9 Remote-Ready Runtime Ports (Codex Q9 · Zero WebRTC/Network Code)
// ---------------------------------------------------------------------------

export interface StewardPortExecutionContext {
  seatInstanceId: string;
  grantGeneration: number;
  taskId?: string;
  operationId?: string;
  expectedRevision?: number;
  deadlineMs?: number;
}

export interface StewardExplorationSlotPort {
  listSlots(opts?: { includeInactive?: boolean; taskId?: string }): ExplorationSlotPublicView[];
  getSlot(slotId: string): ExplorationSlotPublicView | null;
  hasUncommittedChanges(slotId: string): Promise<boolean>;
  sealSlotCheckpoint(
    slotId: string,
    label: string,
    opts?: { agent?: AgentSessionIdentity },
  ): Promise<{ checkpointId: string; snapshotId: string; slot: ExplorationSlotPublicView }>;
  releaseSlot(slotId: string, reason: string): { slot: ExplorationSlotPublicView };
}

export interface StewardMultiNodeMergePort {
  getPlan(mergeId: string): MultiNodeMergePlan | null;
  openAgentMergeSlot(mergeId: string): AgentMergeStagingSlotPublicView;
  submitAgentMergeOutput(
    mergeId: string,
    input: { agent?: AgentSessionIdentity; summary: string },
  ): AgentMergeStagingSlotPublicView;
  verifyAgentMergeOutput(
    mergeId: string,
    opts?: { allowNoOp?: boolean },
  ): {
    plan: MultiNodeMergePlan;
    slot: AgentMergeStagingSlotPublicView;
    readyForHumanConfirm: boolean;
    verificationSummary: string;
  };
}

export interface StewardJobExecutorPort {
  readonly capabilities: readonly ('semantic_merge' | 'branch_explore')[];
  startJob(input: {
    jobId: string;
    adapterId: string;
    slotRef: string;
    ctx: StewardPortExecutionContext;
  }): Promise<{ accepted: boolean; reason?: string }>;
  cancelJob(jobId: string, reason: string): Promise<{ state: 'stopped' | 'stopping' | 'unknown' }>;
  getJobStatus(jobId: string): Promise<{
    state: 'running' | 'completed' | 'stopped' | 'failed' | 'unknown';
    summary?: string;
  }>;
}
