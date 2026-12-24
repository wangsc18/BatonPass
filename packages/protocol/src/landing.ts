/**
 * Shared protocol contracts for BatonPass Landing Milestones M0–M3
 * (`HARNESS_OF_HARNESSES_LANDING_FINAL.md` + `HARNESS_OF_HARNESSES_LANDING_REVIEW.md`).
 *
 * Strictly zero external runtime dependencies and strictly zero expansion of
 * the external 15-tool Host MCP surface.
 */

// ---------------------------------------------------------------------------
// M0-6: Durable Operation Log (JSON route + 2 Codex §2.1 guardrails)
// ---------------------------------------------------------------------------

export type OperationKind =
  | 'host_edit_handback'
  | 'field_cherrypick'
  | 'candidate_publish'
  | 'delivery_dispatch';

export type OperationStatus =
  | 'intent_saved'
  | 'publishing'
  | 'published'
  | 'reconciled'
  | 'cancelled'
  | 'indeterminate_locked'
  | 'failed';

export type OperationViewBackfillTarget =
  | 'process_tree'
  | 'human_decisions'
  | 'delivery_manifest'
  | 'candidate_registry'
  | 'host_copy_session';

export interface OperationSelectedObjectRef {
  visitId: string;
  companyId: string;
  fields?: string[];
}

export interface OperationIntentRecord {
  version: 1;
  txId: string;
  kind: OperationKind;
  status: OperationStatus;
  /** SHA-256 of canonical intent payload; prevents same txId with mismatched payload. */
  payloadDigest: string;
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
  backfilledViews: OperationViewBackfillTarget[];
  /** External idempotency/message anchor (e.g., SMTP Message-ID or ERP businessId+key). */
  externalRef?: string;
  evidence?: string;
  errorReason?: string;
  createdAt: number;
  updatedAt: number;
}

export type OperationReconcileOutcome =
  | 'cancelled_not_executed'
  | 'reconciled_backfilled'
  | 'indeterminate_locked'
  | 'already_settled';

export interface OperationReconcileEntry {
  txId: string;
  targetRef: string;
  outcome: OperationReconcileOutcome;
  reason: string;
  backfilledViews?: OperationViewBackfillTarget[];
  preservedCandidatePath?: string;
}

export interface OperationReconcileReport {
  checkedAt: number;
  entries: OperationReconcileEntry[];
  lockedTargets: string[];
  requiresHumanReview: boolean;
}

// ---------------------------------------------------------------------------
// M0-7: Fixed-Template Spreadsheet Adapter (Single-sheet values-only .xlsx)
// ---------------------------------------------------------------------------

export type SpreadsheetHazardCode =
  | 'multiple_worksheets'
  | 'hidden_worksheet'
  | 'formula_detected'
  | 'comments_detected'
  | 'external_links_detected'
  | 'missing_identity_columns'
  | 'duplicate_identity_key'
  | 'unmapped_column_change'
  | 'invalid_xlsx'
  | 'empty_sheet'
  | 'leaked_company_row'
  | 'disallowed_column';

export interface SpreadsheetIdentityKey {
  visitId: string;
  companyId: string;
}

export interface SpreadsheetRow {
  visitId: string;
  companyId: string;
  /** Canonical column name -> string cell value (values-only, never formulas). */
  fields: Record<string, string>;
  /** 1-based worksheet row number observed at read time (informational only; never used as identity). */
  originalRowNumber: number;
}

export interface TemplateColumnMapping {
  templateId: string;
  /** Raw header cell text -> canonical field name (must map `visitId` and `companyId`). */
  headerToCanonical: Record<string, string>;
  /** Canonical field name -> raw header cell text for writing. */
  canonicalToHeader: Record<string, string>;
  /** Canonical column names expected in this template (must include `visitId` and `companyId`). */
  requiredCanonicalColumns: string[];
}

export interface SpreadsheetParseOk {
  status: 'ok';
  sheetName: string;
  /** Raw headers in worksheet order. */
  headers: string[];
  /** Canonical headers in worksheet order. */
  canonicalHeaders: string[];
  templateId?: string;
  rows: SpreadsheetRow[];
  fileSha256: string;
}

export interface SpreadsheetNeedsIdentification {
  status: 'needs_identification';
  reasons: SpreadsheetHazardCode[];
  details: string[];
  preserveBoth: true;
  fileSha256?: string;
}

export type SpreadsheetParseResult = SpreadsheetParseOk | SpreadsheetNeedsIdentification;

export interface CleanWorkbookAuditResult {
  clean: boolean;
  reasons: SpreadsheetHazardCode[];
  details: string[];
  rowCount: number;
  headers: string[];
  sha256: string;
}

// ---------------------------------------------------------------------------
// M1: Host-Private Editable Copy & Product-Generated Handoff Manifest
// ---------------------------------------------------------------------------

export interface HostCopyFieldDiff {
  visitId: string;
  companyId: string;
  field: string;
  headerLabel?: string;
  beforeValue: string;
  afterValue: string;
}

export type HostCopySessionStatus =
  | 'active'
  | 'pending_handback'
  | 'committed'
  | 'discarded'
  | 'conflict_locked';

export interface HostCopySessionRecord {
  version: 1;
  sessionId: string;
  taskId?: string;
  branchId: string;
  sourceFilePath: string;
  /** Stored under app-private persistent directory (NEVER ~/Library/Caches). */
  privateCopyPath: string;
  baselineDigest: string;
  templateId?: string;
  targetLabel: string;
  /** Explicit scope shown before handback, e.g. "仅这次拜访". */
  scopeSummary: string;
  status: HostCopySessionStatus;
  createdAt: number;
  updatedAt: number;
  lastDiffs?: HostCopyFieldDiff[];
  committedTxId?: string;
  decisionId?: string;
  /** Optional "try once on copy" demonstration target (collapsed by default per §2). */
  demoTrialCopyPath?: string;
}

export type HandoffItemDeliveryState =
  | 'allowed'
  | 'delivered'
  | 'not_delivered'
  | 'unknown';

export interface HandoffManifestItem {
  itemId: string;
  label: string;
  kind: 'file' | 'decision' | 'artifact' | 'context' | 'demo_example';
  state: HandoffItemDeliveryState;
  versionRef?: string;
  reason?: string;
}

export interface HandoffManifestRecord {
  version: 1;
  manifestId: string;
  taskId?: string;
  batonId?: string;
  branchId: string;
  fromHarness: string;
  toHarness?: string;
  /** First-trial honest identity claim (no issued session credentials yet per §2). */
  harnessIdentityStatus: 'unverified';
  generatedAt: number;
  items: HandoffManifestItem[];
  verifiedDecisions: string[];
  observedEdits: string[];
  attentionItems: string[];
  gaps: string[];
}

// ---------------------------------------------------------------------------
// M2: Single-File Candidate & Field-Level 3-Way Merge
// ---------------------------------------------------------------------------

export const FILE_CANDIDATE_SCOPE_NOTICE =
  '这次只分出这一个文件。同目录其他文件、应用内存和已发出的请求不在分叉里。';

export interface FileCandidateRecord {
  version: 1;
  candidateId: string;
  taskId?: string;
  branchId: string;
  /** Source file inside an already-authorized shared directory. */
  sourceFilePath: string;
  /** Candidate file created inside the SAME already-authorized shared directory. */
  candidateFilePath: string;
  candidateFileName: string;
  /** Content SHA-256 of the common baseline at creation time. */
  baselineDigest: string;
  /** Human-readable input version reference (e.g. nodeId or short SHA). */
  inputVersionRef: string;
  /** Declared premise for this candidate (shown side-by-side when comparing). */
  declaredPremise: string;
  creator: string;
  creatorIdentityStatus: 'host_user' | 'unverified';
  /** Fixed mandatory notice stating exact fork scope (§2.1). */
  scopeNotice: string;
  status: 'active' | 'archived' | 'superseded';
  rejectedReason?: string;
  createdAt: number;
  updatedAt: number;
}

export type FieldMergeCellOutcome =
  | 'skip_unchanged'
  | 'skip_already_equal'
  | 'clean_apply'
  | 'hold_conflict'
  | 'needs_identification';

export interface FieldMergeItemPlan {
  visitId: string;
  companyId: string;
  field: string;
  baseValue: string;
  targetValue: string;
  sourceValue: string;
  outcome: FieldMergeCellOutcome;
  chosenValue?: string;
  reason?: string;
}

export interface FieldMergeDecisionConflict {
  decisionId: string;
  summary: string;
  visitId: string;
  companyId: string;
  field: string;
  decisionValue: string;
  incomingValue: string;
  message: string;
}

export interface FieldMergePreviewPlan {
  mergeId: string;
  baseDigest: string;
  targetDigest: string;
  sourceDigest: string;
  targetFilePath: string;
  sourceFilePath: string;
  privateDraftPath?: string;
  status: 'ready_to_approve' | 'no_op' | 'hold_conflict' | 'needs_identification';
  items: FieldMergeItemPlan[];
  preservedFieldsSummary: Array<{
    visitId: string;
    companyId: string;
    field: string;
    value: string;
  }>;
  decisionConflicts: FieldMergeDecisionConflict[];
  hazards?: SpreadsheetHazardCode[];
  hazardDetails?: string[];
  createdAt: number;
}

// ---------------------------------------------------------------------------
// M3: Controlled Exit Manifest, Staging & Reply-to-Original Mapper
// ---------------------------------------------------------------------------

export type ControlledExitChannelId =
  | 'test_smtp_host_adapter'
  | 'demo_erp_host_adapter';

export type OutOfScopeExitChannelId =
  | 'vm_arbitrary_outbound'
  | 'external_client_host_tools'
  | 'web_seat_submission';

export type DeliveryItemStatus =
  | 'staged'
  | 'previewed'
  | 'approved'
  | 'intent_saved'
  | 'submitted'
  | 'unknown'
  | 'verified'
  | 'failed'
  | 'out_of_preview_scope';

export type DeliveryEvidenceLevel =
  | 'independently_verified'
  | 'same_source_unverified'
  | 'missing_evidence'
  | 'stale_evidence';

export interface DeliveryFrozenAttachment {
  filename: string;
  contentType: string;
  frozenPath: string;
  sha256: string;
  byteLength: number;
  companyId: string;
  allowedFields: string[];
  pageToObjectMap?: Record<string, SpreadsheetIdentityKey>;
}

export interface DeliveryEmailPayload {
  envelopeFrom: string;
  envelopeTo: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  messageId: string;
  attachments: DeliveryFrozenAttachment[];
}

export interface DeliveryErpPayload {
  environment: string;
  endpointUrl: string;
  businessId: string;
  companyId: string;
  idempotencyKey: string;
  targetRecordVersion?: string;
  fieldsToWrite: Record<string, string>;
}

export interface DeliveryApprovalAnchor {
  approvedAt: number;
  payloadSha256: string;
  scopeSummary: string;
  grantGeneration?: number;
  /** If human manually proceeded despite unverified evidence, level NEVER upgrades. */
  explicitOverrideUnverified?: boolean;
}

export interface DeliveryItemRecord {
  version: 1;
  itemId: string;
  batchId: string;
  channel: ControlledExitChannelId | OutOfScopeExitChannelId;
  status: DeliveryItemStatus;
  companyId: string;
  visitId: string;
  evidenceLevel: DeliveryEvidenceLevel;
  evidenceNotes?: string;
  /** False whenever evidenceLevel !== 'independently_verified' (excluded from batch select-all). */
  allowBatchSelectAll: boolean;
  payloadSha256: string;
  email?: DeliveryEmailPayload;
  erp?: DeliveryErpPayload;
  /** Shared dependency digests; changing any invalidates dependent approvals. */
  sharedDependencyDigests?: Record<string, string>;
  approvalAnchor?: DeliveryApprovalAnchor;
  txId?: string;
  submittedAt?: number;
  serverReceipt?: string;
  verifiedAt?: number;
  verificationEvidence?: string;
  failureReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DeliveryExitManifest {
  controlledExits: Array<{
    channel: ControlledExitChannelId;
    label: string;
    endpoint: string;
    previewable: true;
    hostExecuted: true;
  }>;
  outOfScopeExits: Array<{
    channel: OutOfScopeExitChannelId;
    label: string;
    previewable: false;
    notice: string;
  }>;
}

export interface IncomingReplyCandidate {
  version: 1;
  candidateId: string;
  replyMessageId: string;
  inReplyTo?: string;
  references?: string[];
  from: string;
  subject: string;
  bodyText: string;
  resolutionStatus: 'mapped_to_original' | 'ambiguous_needs_human_pick';
  matchedDeliveryItemId?: string;
  matchedVisitId?: string;
  matchedCompanyId?: string;
  matchedOriginalPage?: number;
  originalSentSummary?: string;
  proposedPatch?: {
    timeAccepted?: boolean;
    pricePending?: boolean;
    note: string;
  };
  ambiguityReasons?: string[];
  /** Reply ingestion NEVER auto-commits, NEVER resends, NEVER writes ERP. */
  humanApproved: boolean;
  autoTriggersSend: false;
  autoTriggersErpWrite: false;
  createdAt: number;
}
