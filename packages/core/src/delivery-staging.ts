/**
 * M3 · Controlled Exit Manifest, Frozen-Payload Delivery Staging State Machine,
 * Independent Verification, and Reply-to-Original Mapper (`DeliveryStagingManager`).
 *
 * Strictly implements:
 * - `HARNESS_OF_HARNESSES_LANDING_FINAL.md` (§2.4, §四 M3)
 * - `HARNESS_OF_HARNESSES_LANDING_REVIEW.md` (§6, §6.1, §7)
 * - `HARNESS_OF_HARNESSES_CONSENSUS.md` (four red lines)
 *
 * Durability & security invariants:
 * - Stored under app-private persistent directory (`~/.batonpass/delivery-staging/`, `0o700`/`0o600`),
 *   strictly refusing `~/Library/Caches` or symlinks.
 * - Atomic persist-first CoW writes (`O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmod(0o600)` + `fsync(fd)` +
 *   `rename` + parent dir `fsync`).
 * - Frozen attachment copies are written once into `<stagingDir>/frozen-attachments/` and verified by
 *   SHA-256 + byteLength on BOTH preview and dispatch — preview and send strictly read the exact same copy.
 * - Only `127.0.0.1` loopback endpoints are accepted for controlled exits; out-of-scope channels are
 *   always marked `out_of_preview_scope` and blocked from preview, batch select-all, approval, and dispatch.
 * - Zero external npm dependencies.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type {
  CleanWorkbookAuditResult,
  ControlledExitChannelId,
  DeliveryApprovalAnchor,
  DeliveryEmailPayload,
  DeliveryErpPayload,
  DeliveryEvidenceLevel,
  DeliveryExitManifest,
  DeliveryFrozenAttachment,
  DeliveryItemRecord,
  DeliveryItemStatus,
  IncomingReplyCandidate,
  OperationIntentRecord,
  OperationKind,
  OperationSelectedObjectRef,
  OperationViewBackfillTarget,
  OutOfScopeExitChannelId,
  SpreadsheetIdentityKey,
  TemplateColumnMapping,
} from '@batonpass/protocol';
import { writeAllFdSync } from './fast-fs-client.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';
import { DurableOperationLog } from './operation-log.js';
import { auditCleanWorkbook } from './spreadsheet-template.js';
import { sendSmtpMail, TestSmtpError } from './test-smtp-server.js';

// ---------------------------------------------------------------------------
// Constants & Channel Classification
// ---------------------------------------------------------------------------

export const DEFAULT_DELIVERY_STAGING_DIR = path.join(DEFAULT_USER_STATE_DIR, 'delivery-staging');
export const MAX_DELIVERY_STATE_BYTES = 8 * 1024 * 1024; // 8 MiB

export const CONTROLLED_EXIT_CHANNELS: readonly ControlledExitChannelId[] = [
  'test_smtp_host_adapter',
  'demo_erp_host_adapter',
] as const;

export const OUT_OF_SCOPE_EXIT_CHANNELS: readonly OutOfScopeExitChannelId[] = [
  'vm_arbitrary_outbound',
  'external_client_host_tools',
  'web_seat_submission',
] as const;

const CONTROLLED_EXIT_SET = new Set<string>(CONTROLLED_EXIT_CHANNELS);
const OUT_OF_SCOPE_EXIT_SET = new Set<string>(OUT_OF_SCOPE_EXIT_CHANNELS);

const VALID_EVIDENCE_LEVELS = new Set<DeliveryEvidenceLevel>([
  'independently_verified',
  'same_source_unverified',
  'missing_evidence',
  'stale_evidence',
]);

const VALID_ITEM_STATUSES = new Set<DeliveryItemStatus>([
  'staged',
  'previewed',
  'approved',
  'intent_saved',
  'submitted',
  'unknown',
  'verified',
  'failed',
  'out_of_preview_scope',
]);

const IMMUTABLE_POST_DISPATCH_STATUSES = new Set<DeliveryItemStatus>([
  'intent_saved',
  'submitted',
  'unknown',
  'verified',
  'failed',
]);

const SENT_STATUSES = new Set<DeliveryItemStatus>(['submitted', 'verified', 'unknown']);

export function isControlledExitChannel(channel: string): channel is ControlledExitChannelId {
  return CONTROLLED_EXIT_SET.has(channel);
}

export function isOutOfScopeExitChannel(channel: string): channel is OutOfScopeExitChannelId {
  return OUT_OF_SCOPE_EXIT_SET.has(channel);
}

// ---------------------------------------------------------------------------
// Error Model
// ---------------------------------------------------------------------------

export type DeliveryStagingErrorCode =
  | 'INVALID_STORE'
  | 'CACHES_DIR_FORBIDDEN'
  | 'INVALID_INPUT'
  | 'NON_LOOPBACK_ENDPOINT'
  | 'OUT_OF_PREVIEW_SCOPE'
  | 'ITEM_NOT_FOUND'
  | 'CANDIDATE_NOT_FOUND'
  | 'INVALID_TRANSITION'
  | 'ITEM_IMMUTABLE_AFTER_DISPATCH'
  | 'UNVERIFIED_EVIDENCE_REQUIRES_EXPLICIT_OVERRIDE'
  | 'APPROVAL_PAYLOAD_MISMATCH'
  | 'APPROVAL_STALE'
  | 'GRANT_GENERATION_MISMATCH'
  | 'FROZEN_ATTACHMENT_TAMPERED'
  | 'ATTACHMENT_AUDIT_UNAVAILABLE'
  | 'ATTACHMENT_NOT_CLEAN'
  | 'OPERATION_LOG_REQUIRED'
  | 'INTENT_PERSIST_FAILED'
  | 'DUPLICATE_DISPATCH_BLOCKED'
  | 'ADAPTER_NOT_CONFIGURED'
  | 'VERIFIER_NOT_CONFIGURED';

export class DeliveryStagingError extends Error {
  readonly code: DeliveryStagingErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: DeliveryStagingErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DeliveryStagingError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Adapter Interfaces (Dependency Injection + Real Module Integration)
// ---------------------------------------------------------------------------

export interface DeliveryOperationIntentInput {
  txId: string;
  kind: OperationKind;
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
  externalRef?: string;
  evidence?: string;
}

/**
 * Structural contract matching `DurableOperationLog` (`packages/core/src/operation-log.ts`).
 */
export interface DeliveryOperationLogAdapter {
  recordIntent(input: DeliveryOperationIntentInput): OperationIntentRecord;
  getIntent(txId: string): OperationIntentRecord | undefined | null;
  isTargetLocked(targetRef: string): boolean;
  markPublishing?(txId: string): OperationIntentRecord;
  markPublished?(txId: string, evidence?: string): OperationIntentRecord;
  markViewBackfilled?(txId: string, view: OperationViewBackfillTarget): OperationIntentRecord;
  markReconciled?(txId: string, evidence?: string): OperationIntentRecord;
  markFailed?(txId: string, reason: string): OperationIntentRecord;
  markIndeterminateLocked?(txId: string, reason: string): OperationIntentRecord;
  unlockTargetAfterHumanResolution?(targetRef: string, resolutionNote: string): unknown;
}

/**
 * Structural contract matching `auditCleanWorkbook` (`packages/core/src/spreadsheet-template.ts`).
 */
export type CleanAttachmentAuditor = (
  filePath: string,
  opts: {
    expectedCompanyId: string;
    allowedCanonicalColumns: string[];
    mapping?: TemplateColumnMapping;
  },
) => CleanWorkbookAuditResult;

export interface SmtpSendRequest {
  envelopeFrom: string;
  envelopeTo: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  messageId: string;
  attachments: Array<{
    filename: string;
    contentType: string;
    content: Buffer;
  }>;
}

export interface SmtpSendResult {
  accepted: boolean;
  serverReceipt: string;
  /** True ONLY when the adapter proves the server did not accept or deliver the message. */
  effectProvenAbsent?: boolean;
  errorMessage?: string;
}

export interface SmtpDispatchAdapter {
  sendMail(req: SmtpSendRequest): Promise<SmtpSendResult>;
}

export interface SmtpInboxAttachmentSummary {
  index: number;
  filename: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

export interface SmtpInboxMessageSummary {
  messageId: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  bodyText: string;
  attachments: SmtpInboxAttachmentSummary[];
}

export interface SmtpAttachmentDownload {
  content: Buffer;
  sha256?: string;
  contentType?: string;
}

export interface SmtpVerificationClient {
  getInbox(recipient: string): Promise<SmtpInboxMessageSummary[]>;
  getAttachment(messageId: string, index: number): Promise<SmtpAttachmentDownload>;
}

export interface ErpWriteRequest {
  environment: string;
  endpointUrl: string;
  businessId: string;
  companyId: string;
  idempotencyKey: string;
  targetRecordVersion?: string;
  fields: Record<string, string>;
}

export interface ErpWriteResult {
  accepted: boolean;
  serverReceipt: string;
  recordVersion?: string;
  /** True ONLY when the server explicitly rejected before committing any record. */
  effectProvenAbsent?: boolean;
  errorMessage?: string;
}

export interface ErpDispatchAdapter {
  writeVisit(req: ErpWriteRequest): Promise<ErpWriteResult>;
}

export interface ErpVisitLookupRecord {
  businessId: string;
  companyId: string;
  idempotencyKey?: string;
  version?: string | number;
  fields: Record<string, string>;
  /** Number of committed writes recorded on the ERP server for this businessId. */
  commitCount: number;
}

export interface ErpVerificationClient {
  getVisitByBusinessId(businessId: string): Promise<ErpVisitLookupRecord | null>;
}

// ---------------------------------------------------------------------------
// Public Input / Output Types
// ---------------------------------------------------------------------------

export interface ExitManifestEndpoints {
  smtpEndpoint?: string;
  erpEndpoint?: string;
}

export interface DeliveryAttachmentInput {
  filename: string;
  contentType: string;
  /** Source file path to freeze from (mutually exclusive with `content`). */
  sourcePath?: string;
  /** Raw bytes to freeze directly (mutually exclusive with `sourcePath`). */
  content?: Buffer;
  companyId: string;
  allowedFields: string[];
  pageToObjectMap?: Record<string, SpreadsheetIdentityKey>;
}

export interface StageEmailItemInput {
  itemId?: string;
  batchId: string;
  companyId: string;
  visitId: string;
  evidenceLevel: DeliveryEvidenceLevel;
  evidenceNotes?: string;
  envelopeFrom: string;
  envelopeTo: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  messageId?: string;
  attachments: DeliveryAttachmentInput[];
  sharedDependencyDigests?: Record<string, string>;
}

export interface StageErpItemInput {
  itemId?: string;
  batchId: string;
  companyId: string;
  visitId: string;
  evidenceLevel: DeliveryEvidenceLevel;
  evidenceNotes?: string;
  environment: string;
  endpointUrl: string;
  businessId: string;
  idempotencyKey?: string;
  targetRecordVersion?: string;
  fieldsToWrite: Record<string, string>;
  sharedDependencyDigests?: Record<string, string>;
}

export interface StageOutOfScopeItemInput {
  itemId?: string;
  batchId: string;
  channel: OutOfScopeExitChannelId | string;
  companyId: string;
  visitId: string;
  evidenceLevel?: DeliveryEvidenceLevel;
  evidenceNotes?: string;
  description?: string;
}

export interface UpdateEmailItemPatch {
  envelopeFrom?: string;
  envelopeTo?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  bodyText?: string;
  attachments?: DeliveryAttachmentInput[];
  evidenceLevel?: DeliveryEvidenceLevel;
  evidenceNotes?: string;
  sharedDependencyDigests?: Record<string, string>;
}

export interface UpdateErpItemPatch {
  environment?: string;
  endpointUrl?: string;
  businessId?: string;
  targetRecordVersion?: string;
  fieldsToWrite?: Record<string, string>;
  evidenceLevel?: DeliveryEvidenceLevel;
  evidenceNotes?: string;
  sharedDependencyDigests?: Record<string, string>;
}

export interface DeliveryMutationResult {
  item: DeliveryItemRecord;
  invalidatedApproval: boolean;
  invalidatedPreview: boolean;
}

export interface SharedDependencyUpdateReport {
  updatedDependencies: Record<string, string>;
  invalidatedItemIds: string[];
  updatedStagedItemIds: string[];
  untouchedCompletedItemIds: string[];
}

export interface DeliveryEmailPreviewAttachment {
  filename: string;
  contentType: string;
  frozenPath: string;
  sha256: string;
  byteLength: number;
  companyId: string;
  allowedFields: string[];
  pageToObjectMap?: Record<string, SpreadsheetIdentityKey>;
  audit?: CleanWorkbookAuditResult;
}

export interface DeliveryItemPreview {
  item: DeliveryItemRecord;
  payloadSha256: string;
  canApproveViaBatchSelectAll: boolean;
  requiresExplicitUnverifiedOverride: boolean;
  emailPreview?: {
    envelopeFrom: string;
    envelopeTo: string[];
    cc: string[];
    bcc: string[];
    subject: string;
    bodyText: string;
    messageId: string;
    attachments: DeliveryEmailPreviewAttachment[];
  };
  erpPreview?: DeliveryErpPayload;
}

export interface ApproveItemInput {
  scopeSummary: string;
  expectedPayloadSha256?: string;
  grantGeneration?: number;
  /** Required when `evidenceLevel !== 'independently_verified'`. Never upgrades `evidenceLevel`. */
  explicitOverrideUnverified?: boolean;
}

export interface BatchSelectAllResult {
  eligibleItemIds: string[];
  excluded: Array<{
    itemId: string;
    status: DeliveryItemStatus;
    channel: DeliveryItemRecord['channel'];
    evidenceLevel: DeliveryEvidenceLevel;
    reason: string;
  }>;
}

export interface BatchApproveResult {
  approvedItemIds: string[];
  skipped: Array<{
    itemId: string;
    status: DeliveryItemStatus;
    channel: DeliveryItemRecord['channel'];
    evidenceLevel: DeliveryEvidenceLevel;
    reason: string;
  }>;
}

export interface DispatchItemOptions {
  /** Optional explicit one-shot action/tx ID; replaying a previously used ID is blocked. */
  actionId?: string;
  /** Optional live grant generation to check against `approvalAnchor.grantGeneration`. */
  currentGrantGeneration?: number;
}

export interface DispatchItemResult {
  item: DeliveryItemRecord;
  txId: string;
  status: 'submitted' | 'unknown' | 'failed';
  serverReceipt?: string;
  statusSummary: string;
}

export interface DispatchBatchResult {
  dispatched: DispatchItemResult[];
  skipped: Array<{
    itemId: string;
    status: DeliveryItemStatus;
    reason: string;
  }>;
  errors: Array<{
    itemId: string;
    code: DeliveryStagingErrorCode | 'UNKNOWN_ERROR';
    message: string;
  }>;
}

export interface VerificationResult {
  item: DeliveryItemRecord;
  verified: boolean;
  status: DeliveryItemStatus;
  summary: string;
  mismatches: string[];
}

export interface ReconcileInterruptedReport {
  checkedAt: number;
  promotedToUnknown: string[];
  alreadySettled: string[];
}

export interface IncomingReplyInput {
  /** Reply Message-ID (accepts either `replyMessageId` or `messageId` from `StoredSmtpReply`). */
  replyMessageId?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  from: string;
  to?: string | string[];
  subject: string;
  bodyText: string;
  /** Explicit page referenced by the sender (if omitted, parsed from `bodyText`). */
  referencedPage?: number;
  /** Explicit forwarded flag (also auto-detected from subject/body). */
  isForwarded?: boolean;
  /**
   * Optional current (possibly reordered) page map for honest audit annotation only.
   * NEVER used to guess or replace the original sent version's `pageToObjectMap`.
   */
  currentPageToObjectMap?: Record<string, SpreadsheetIdentityKey>;
  receivedAt?: number;
}

export interface DeliveryStagingManagerOptions {
  /** Private persistent directory (`0o700`, default `~/.batonpass/delivery-staging/`, NEVER `Caches`). */
  stagingDir?: string;
  /** Configured loopback endpoints reported in `getExitManifest()`. */
  endpoints?: ExitManifestEndpoints;
  /**
   * Durable operation log used to persist send intent BEFORE side effects.
   * Defaults to a real `DurableOperationLog` under `<stagingDir>/operation-log/`.
   * Pass `null` explicitly only to test fail-closed behavior when unavailable.
   */
  operationLog?: DeliveryOperationLogAdapter | null;
  /**
   * Clean workbook auditor enforced before dispatching email attachments.
   * Defaults to real `auditCleanWorkbook` from `./spreadsheet-template.js`.
   * Pass `null` explicitly only to test fail-closed behavior when unavailable.
   */
  attachmentAuditor?: CleanAttachmentAuditor | null;
  /** Optional template mapping passed through to `attachmentAuditor`. */
  templateMapping?: TemplateColumnMapping;
  /** Host SMTP adapter for `test_smtp_host_adapter`. */
  smtpAdapter?: SmtpDispatchAdapter;
  /** Independent HTTP readback client for verifying sent mail from the receiving end. */
  smtpVerifier?: SmtpVerificationClient;
  /** Host ERP adapter for `demo_erp_host_adapter`. */
  erpAdapter?: ErpDispatchAdapter;
  /** Independent HTTP readback client for verifying ERP commits from the server side. */
  erpVerifier?: ErpVerificationClient;
  /** Optional retention window for original sent versions; expired versions trigger human pick on reply. */
  originalVersionRetentionMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Persisted State Format
// ---------------------------------------------------------------------------

interface PersistedDeliveryStagingState {
  version: 1;
  items: DeliveryItemRecord[];
  replyCandidates: IncomingReplyCandidate[];
  /** Monotonic per-item attachment revision counter so new frozen copies never collide. */
  attachmentRevisions: Record<string, number>;
  /** Used transaction / action IDs persisted across restarts to guarantee zero replay resends. */
  usedTxIds: string[];
  /** Dispatched external refs (`smtp:<msgId>` or `erp:<businessId>:<idempotencyKey>`) to block replays. */
  usedExternalRefs: string[];
  /** Explicitly expired original sent delivery item IDs (cannot be substituted with current version). */
  expiredOriginalItemIds: string[];
}

// ---------------------------------------------------------------------------
// Utility Helpers (Canonical Digest, Loopback Validation, Atomic 0o600 I/O)
// ---------------------------------------------------------------------------

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeValue(entry));
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    out[key] = canonicalizeValue(obj[key]);
  }
  return out;
}

/**
 * Deterministic canonical JSON + SHA-256 hex digest (key-order invariant).
 */
export function computeDeliveryCanonicalDigest(value: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeValue(value));
  return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertNotCachesPath(dirPath: string): void {
  const normalized = path.resolve(dirPath).replace(/\\/g, '/');
  if (
    normalized.includes('/Library/Caches/') ||
    normalized.endsWith('/Library/Caches') ||
    /(?:^|\/)Caches(?:\/|$)/.test(normalized)
  ) {
    throw new DeliveryStagingError(
      'CACHES_DIR_FORBIDDEN',
      `Refusing Caches directory for persistent delivery staging: ${normalized}`,
    );
  }
}

export function assertLoopbackEndpoint(endpoint: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new DeliveryStagingError(
      'NON_LOOPBACK_ENDPOINT',
      `${label} must be a valid 127.0.0.1 loopback URL, got: ${endpoint}`,
    );
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new DeliveryStagingError(
      'NON_LOOPBACK_ENDPOINT',
      `${label} MUST bind strictly to 127.0.0.1 (refusing host "${parsed.hostname}")`,
    );
  }
  return parsed;
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(dirFd);
  } catch {
    // On some filesystems O_RDONLY dir fsync may return EINVAL/EBADF; ignore only if unsupported.
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd);
      } catch {}
    }
  }
}

function writeBufferAtomic0600(targetPath: string, payload: Buffer, prefix: string): void {
  const resolvedPath = path.resolve(targetPath);
  const parentDir = ensurePrivateUserDir(path.dirname(resolvedPath));

  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new DeliveryStagingError(
        'INVALID_STORE',
        `Refusing unsafe target (symlink or non-file): ${resolvedPath}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const tmpPath = path.join(
    parentDir,
    `.${prefix}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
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
  fsyncDirectoryBestEffort(parentDir);
}

function readRegularFileStrict(filePath: string, enforceMode0600: boolean): Buffer {
  const resolvedPath = path.resolve(filePath);
  const st = fs.lstatSync(resolvedPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DeliveryStagingError(
      'INVALID_STORE',
      `Refusing symlink or non-regular file: ${resolvedPath}`,
    );
  }
  if (enforceMode0600 && typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (st.uid !== uid) {
      throw new DeliveryStagingError(
        'INVALID_STORE',
        `File not owned by current user: ${resolvedPath}`,
      );
    }
    if ((st.mode & 0o077) !== 0) {
      throw new DeliveryStagingError(
        'INVALID_STORE',
        `File has overly broad permissions (${(st.mode & 0o777).toString(8)}): ${resolvedPath}`,
      );
    }
  }
  return fs.readFileSync(resolvedPath);
}

function sanitizeSafeFileSegment(raw: string, maxLen = 64): string {
  const cleaned = path
    .basename(raw)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, maxLen);
  return cleaned || 'attachment.bin';
}

function normalizeEmailAddress(raw: string): string {
  const trimmed = raw.trim();
  const angleMatch = trimmed.match(/<([^<>@\s]+@[^<>@\s]+)>/);
  const addr = angleMatch?.[1] ?? trimmed;
  return addr.trim().toLowerCase();
}

function normalizeMessageId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const unwrapped = trimmed.replace(/^<+/, '').replace(/>+$/, '').trim();
  return unwrapped.toLowerCase();
}

function formatMessageId(raw?: string, itemId?: string): string {
  if (raw && raw.trim()) {
    const trimmed = raw.trim();
    return trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed : `<${trimmed}>`;
  }
  const idPart = (itemId || crypto.randomBytes(6).toString('hex')).replace(/[^a-zA-Z0-9._-]/g, '');
  return `<${idPart}.${crypto.randomBytes(6).toString('hex')}@batonpass.local>`;
}

function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}

function normalizeStringList(values?: string[]): string[] {
  if (!Array.isArray(values)) return [];
  return values.map((v) => v.trim()).filter((v) => v.length > 0);
}

function normalizeStringRecord(rec?: Record<string, string>): Record<string, string> | undefined {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const key of Object.keys(rec).sort()) {
    const val = rec[key];
    if (typeof val === 'string') {
      out[key] = val;
    }
  }
  return out;
}

function isSpreadsheetAttachment(att: Pick<DeliveryFrozenAttachment, 'filename' | 'contentType'>): boolean {
  const lowerName = att.filename.toLowerCase();
  const lowerType = att.contentType.toLowerCase();
  return (
    lowerName.endsWith('.xlsx') ||
    lowerType.includes('spreadsheetml') ||
    lowerType.includes('ms-excel')
  );
}

function computeEmailPayloadSha256(
  companyId: string,
  visitId: string,
  email: DeliveryEmailPayload,
  sharedDependencyDigests?: Record<string, string>,
): string {
  return computeDeliveryCanonicalDigest({
    channel: 'test_smtp_host_adapter',
    companyId,
    visitId,
    envelopeFrom: email.envelopeFrom,
    envelopeTo: email.envelopeTo,
    cc: email.cc ?? [],
    bcc: email.bcc ?? [],
    subject: email.subject,
    bodyText: email.bodyText,
    messageId: email.messageId,
    attachments: email.attachments.map((att) => ({
      filename: att.filename,
      contentType: att.contentType,
      sha256: att.sha256,
      byteLength: att.byteLength,
      companyId: att.companyId,
      allowedFields: [...att.allowedFields],
      pageToObjectMap: att.pageToObjectMap ?? null,
    })),
    sharedDependencyDigests: sharedDependencyDigests ?? null,
  });
}

function computeErpPayloadSha256(
  companyId: string,
  visitId: string,
  erp: DeliveryErpPayload,
  sharedDependencyDigests?: Record<string, string>,
): string {
  return computeDeliveryCanonicalDigest({
    channel: 'demo_erp_host_adapter',
    companyId,
    visitId,
    environment: erp.environment,
    endpointUrl: erp.endpointUrl,
    businessId: erp.businessId,
    erpCompanyId: erp.companyId,
    idempotencyKey: erp.idempotencyKey,
    targetRecordVersion: erp.targetRecordVersion ?? null,
    fieldsToWrite: erp.fieldsToWrite,
    sharedDependencyDigests: sharedDependencyDigests ?? null,
  });
}

function computeItemPayloadSha256(item: DeliveryItemRecord): string {
  if (item.channel === 'test_smtp_host_adapter' && item.email) {
    return computeEmailPayloadSha256(
      item.companyId,
      item.visitId,
      item.email,
      item.sharedDependencyDigests,
    );
  }
  if (item.channel === 'demo_erp_host_adapter' && item.erp) {
    return computeErpPayloadSha256(
      item.companyId,
      item.visitId,
      item.erp,
      item.sharedDependencyDigests,
    );
  }
  return computeDeliveryCanonicalDigest({
    channel: item.channel,
    companyId: item.companyId,
    visitId: item.visitId,
    outOfScope: true,
    evidenceNotes: item.evidenceNotes ?? null,
  });
}

function buildExternalRef(item: DeliveryItemRecord): string {
  if (item.channel === 'test_smtp_host_adapter' && item.email) {
    return `smtp:${normalizeMessageId(item.email.messageId)}`;
  }
  if (item.channel === 'demo_erp_host_adapter' && item.erp) {
    return `erp:${item.erp.businessId}:${item.erp.idempotencyKey}`;
  }
  return `out_of_scope:${item.itemId}`;
}

function buildTargetRef(item: DeliveryItemRecord): string {
  if (item.channel === 'test_smtp_host_adapter' && item.email) {
    return `delivery:smtp:${item.itemId}`;
  }
  if (item.channel === 'demo_erp_host_adapter' && item.erp) {
    return `delivery:erp:${item.erp.businessId}:${item.itemId}`;
  }
  return `delivery:out_of_scope:${item.itemId}`;
}

// ---------------------------------------------------------------------------
// Controlled Exit Manifest (§2.4 & Codex §6)
// ---------------------------------------------------------------------------

export function getExitManifest(endpoints?: ExitManifestEndpoints): DeliveryExitManifest {
  const smtpEndpoint = endpoints?.smtpEndpoint ?? 'smtp://127.0.0.1:2525';
  const erpEndpoint = endpoints?.erpEndpoint ?? 'http://127.0.0.1:4390';

  if (endpoints?.smtpEndpoint) {
    assertLoopbackEndpoint(endpoints.smtpEndpoint, 'SMTP controlled exit endpoint');
  }
  if (endpoints?.erpEndpoint) {
    assertLoopbackEndpoint(endpoints.erpEndpoint, 'ERP controlled exit endpoint');
  }

  return {
    controlledExits: [
      {
        channel: 'test_smtp_host_adapter',
        label: '宿主隔离测试邮件适配器（127.0.0.1 SMTP + 独立 HTTP 收件箱查证）',
        endpoint: smtpEndpoint,
        previewable: true,
        hostExecuted: true,
      },
      {
        channel: 'demo_erp_host_adapter',
        label: '宿主演示 ERP 适配器（127.0.0.1 HTTP 幂等写入 + 独立查询核对）',
        endpoint: erpEndpoint,
        previewable: true,
        hostExecuted: true,
      },
    ],
    outOfScopeExits: [
      {
        channel: 'vm_arbitrary_outbound',
        label: '虚拟机内任意出站流量',
        previewable: false,
        notice: '不在预演范围：VM 内任意出站不经宿主冻结载荷适配器，不显示已预演且不承诺拦截。',
      },
      {
        channel: 'external_client_host_tools',
        label: '外部客户端自带的宿主工具',
        previewable: false,
        notice: '不在预演范围：外部客户端宿主侧工具不在受控出口清单内，不能进入批量放行。',
      },
      {
        channel: 'web_seat_submission',
        label: 'Web 座席点击提交',
        previewable: false,
        notice: '不在预演范围：拦截界面点击不等价于核对最终收件人与附件，首验不纳入可预演出口。',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Chinese & English Reply Parsing Helpers
// ---------------------------------------------------------------------------

const CHINESE_DIGIT_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseReferencedPageFromText(text: string): number | undefined {
  const arabicCn = text.match(/第\s*(\d+)\s*页/);
  if (arabicCn?.[1]) {
    const n = Number.parseInt(arabicCn[1], 10);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  const chineseNum = text.match(/第\s*([一二两三四五六七八九十])\s*页/);
  if (chineseNum?.[1]) {
    const n = CHINESE_DIGIT_MAP[chineseNum[1]];
    if (n) return n;
  }
  const enPage = text.match(/\b(?:page|p\.?)\s*#?\s*(\d+)\b/i);
  if (enPage?.[1]) {
    const n = Number.parseInt(enPage[1], 10);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return undefined;
}

function isForwardedReply(reply: IncomingReplyInput): boolean {
  if (reply.isForwarded === true) return true;
  const subj = reply.subject.trim();
  if (/^(?:fwd|fw)\s*[:：]/i.test(subj) || /^转发\s*[:：]/.test(subj)) {
    return true;
  }
  const body = reply.bodyText;
  if (
    /-----\s*Original Message\s*-----/i.test(body) ||
    /----------\s*Forwarded message\s*---------/i.test(body) ||
    /Begin forwarded message:/i.test(body) ||
    /转发的邮件|以下是转发/.test(body)
  ) {
    return true;
  }
  return false;
}

function extractReplyProposedPatch(bodyText: string): {
  timeAccepted?: boolean;
  pricePending?: boolean;
  note: string;
} {
  const timeAccepted =
    /(?:时间(?:可以|没问题|行|确认|同意|OK|ok|合适)|认可时间|同意时间|拜访时间(?:可以|确认|同意)|time\s+(?:is\s+)?(?:ok|okay|works|accepted|confirmed|fine|good)|accept(?:ed|s)?\s+(?:the\s+)?time)/i.test(
      bodyText,
    );
  const pricePending =
    /(?:价格(?:先别定|未决|待定|暂定|再议|先不定|暂不确定|还没定|稍后确认)|报价(?:先别定|未决|待定|再议|暂不确定)|price\s+(?:is\s+)?(?:pending|tbd|not\s+final|on\s+hold|undecided)|hold\s+on\s+(?:the\s+)?price|don['’]?t\s+(?:finalize|confirm|lock)\s+(?:the\s+)?price)/i.test(
      bodyText,
    );

  let note: string;
  if (timeAccepted && pricePending) {
    note = '这家认可时间，价格未决';
  } else if (timeAccepted) {
    note = '这家认可时间';
  } else if (pricePending) {
    note = '这家价格未决';
  } else {
    note = '已按原发出版定位回信，待人工审阅确认拟带回内容';
  }

  return {
    ...(timeAccepted ? { timeAccepted: true } : {}),
    ...(pricePending ? { pricePending: true } : {}),
    note,
  };
}

// ---------------------------------------------------------------------------
// Built-in Zero-Dependency Loopback HTTP Adapters / Verifiers (127.0.0.1 only)
// ---------------------------------------------------------------------------

interface RawHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function loopbackHttpRequest(opts: {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}): Promise<RawHttpResponse> {
  const parsed = assertLoopbackEndpoint(opts.url, 'Loopback HTTP request');
  if (parsed.protocol !== 'http:') {
    throw new DeliveryStagingError(
      'NON_LOOPBACK_ENDPOINT',
      `Expected http://127.0.0.1 URL, got protocol ${parsed.protocol}`,
    );
  }
  const timeoutMs = opts.timeoutMs ?? 5_000;

  return new Promise<RawHttpResponse>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: parsed.port ? Number(parsed.port) : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: opts.method,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', (err) => reject(err));
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Loopback HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => reject(err));

    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

/**
 * Host SMTP dispatch adapter wrapping `sendSmtpMail` (`127.0.0.1` loopback only).
 */
export function createLoopbackSmtpDispatchAdapter(opts: {
  port: number;
  host?: string;
  heloDomain?: string;
  timeoutMs?: number;
}): SmtpDispatchAdapter {
  const host = opts.host ?? '127.0.0.1';
  if (host !== '127.0.0.1') {
    throw new DeliveryStagingError(
      'NON_LOOPBACK_ENDPOINT',
      `SMTP dispatch adapter MUST bind strictly to 127.0.0.1 (refusing host "${host}")`,
    );
  }
  return {
    async sendMail(req: SmtpSendRequest): Promise<SmtpSendResult> {
      try {
        const res = await sendSmtpMail({
          host: '127.0.0.1',
          port: opts.port,
          envelopeFrom: req.envelopeFrom,
          envelopeTo: req.envelopeTo,
          cc: req.cc,
          bcc: req.bcc,
          subject: req.subject,
          bodyText: req.bodyText,
          messageId: req.messageId,
          attachments: req.attachments,
          heloDomain: opts.heloDomain,
          timeoutMs: opts.timeoutMs,
        });
        return {
          accepted: res.accepted,
          serverReceipt: `${res.lastCode} ${res.lastResponse}`,
        };
      } catch (err) {
        if (
          err instanceof TestSmtpError &&
          err.code === 'SMTP_PROTOCOL_ERROR' &&
          /\b5\d{2}\b/.test(err.message)
        ) {
          return {
            accepted: false,
            serverReceipt: err.message,
            effectProvenAbsent: true,
            errorMessage: err.message,
          };
        }
        throw err;
      }
    },
  };
}

/**
 * Independent HTTP readback client talking directly to `LoopbackTestSmtpServer` (`127.0.0.1`).
 */
export function createLoopbackSmtpVerificationClient(
  httpBaseUrl: string,
  timeoutMs = 5_000,
): SmtpVerificationClient {
  assertLoopbackEndpoint(httpBaseUrl, 'SMTP HTTP verification endpoint');
  const base = httpBaseUrl.replace(/\/+$/, '');

  return {
    async getInbox(recipient: string): Promise<SmtpInboxMessageSummary[]> {
      const res = await loopbackHttpRequest({
        method: 'GET',
        url: `${base}/inboxes/${encodeURIComponent(recipient)}`,
        timeoutMs,
      });
      if (res.statusCode === 404) {
        return [];
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`SMTP HTTP inbox lookup failed with HTTP ${res.statusCode}`);
      }
      const parsed = JSON.parse(res.body.toString('utf8')) as
        | SmtpInboxMessageSummary[]
        | { messages?: SmtpInboxMessageSummary[] };
      if (Array.isArray(parsed)) {
        return parsed;
      }
      if (parsed && Array.isArray(parsed.messages)) {
        return parsed.messages;
      }
      return [];
    },

    async getAttachment(messageId: string, index: number): Promise<SmtpAttachmentDownload> {
      const res = await loopbackHttpRequest({
        method: 'GET',
        url: `${base}/messages/${encodeURIComponent(messageId)}/attachments/${index}`,
        timeoutMs,
      });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`SMTP HTTP attachment download failed with HTTP ${res.statusCode}`);
      }
      const shaHeader = res.headers['x-attachment-sha256'];
      const ctHeader = res.headers['content-type'];
      return {
        content: res.body,
        sha256: typeof shaHeader === 'string' ? shaHeader : undefined,
        contentType: typeof ctHeader === 'string' ? ctHeader : undefined,
      };
    },
  };
}

/**
 * Independently fetches incoming replies from `LoopbackTestSmtpServer` (`127.0.0.1` `GET /replies`).
 */
export async function fetchLoopbackSmtpReplies(
  httpBaseUrl: string,
  filter?: { to?: string; from?: string; inReplyTo?: string },
  timeoutMs = 5_000,
): Promise<IncomingReplyInput[]> {
  assertLoopbackEndpoint(httpBaseUrl, 'SMTP HTTP replies endpoint');
  const base = httpBaseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams();
  if (filter?.to) params.set('to', filter.to);
  if (filter?.from) params.set('from', filter.from);
  if (filter?.inReplyTo) params.set('inReplyTo', filter.inReplyTo);
  const qs = params.toString();
  const res = await loopbackHttpRequest({
    method: 'GET',
    url: `${base}/replies${qs ? `?${qs}` : ''}`,
    timeoutMs,
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`SMTP HTTP replies lookup failed with HTTP ${res.statusCode}`);
  }
  const parsed = JSON.parse(res.body.toString('utf8')) as { replies?: IncomingReplyInput[] };
  return Array.isArray(parsed.replies) ? parsed.replies : [];
}

/**
 * Host HTTP adapter for `LoopbackDemoErpServer` (`127.0.0.1` `POST /api/visits`).
 */
export function createLoopbackErpDispatchAdapter(timeoutMs = 3_000): ErpDispatchAdapter {
  return {
    async writeVisit(req: ErpWriteRequest): Promise<ErpWriteResult> {
      assertLoopbackEndpoint(req.endpointUrl, 'Demo ERP write endpoint');
      const payloadStr = JSON.stringify({
        businessId: req.businessId,
        companyId: req.companyId,
        ...(req.targetRecordVersion ? { targetRecordVersion: req.targetRecordVersion } : {}),
        fields: req.fields,
      });

      const res = await loopbackHttpRequest({
        method: 'POST',
        url: req.endpointUrl,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payloadStr, 'utf8')),
          'Idempotency-Key': req.idempotencyKey,
        },
        body: payloadStr,
        timeoutMs,
      });

      const bodyText = res.body.toString('utf8');
      let parsedBody: Record<string, unknown> | null = null;
      try {
        parsedBody = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null;
      } catch {
        parsedBody = null;
      }

      if (res.statusCode >= 200 && res.statusCode < 300) {
        return {
          accepted: true,
          serverReceipt: `HTTP ${res.statusCode} ${bodyText.slice(0, 300)}`,
          recordVersion:
            parsedBody && (typeof parsedBody.version === 'string' || typeof parsedBody.version === 'number')
              ? String(parsedBody.version)
              : undefined,
        };
      }

      // 4xx validation/conflict or explicit pre-commit rejection proves no record was committed.
      const explicitlyPreCommit =
        (res.statusCode >= 400 && res.statusCode < 500) ||
        Boolean(
          parsedBody &&
            (parsedBody.rejectedBeforeCommit === true ||
              parsedBody.code === 'FAULT_REJECT_BEFORE_COMMIT' ||
              parsedBody.code === 'REJECT_BEFORE_COMMIT' ||
              parsedBody.mode === 'reject_before_commit'),
        );

      return {
        accepted: false,
        serverReceipt: `HTTP ${res.statusCode}`,
        effectProvenAbsent: explicitlyPreCommit,
        errorMessage: `ERP server returned HTTP ${res.statusCode}: ${bodyText.slice(0, 300)}`,
      };
    },
  };
}

/**
 * Independent HTTP readback client for `LoopbackDemoErpServer` (`127.0.0.1` `GET /api/visits/:businessId`).
 */
export function createLoopbackErpVerificationClient(
  httpBaseUrl: string,
  timeoutMs = 3_000,
): ErpVerificationClient {
  assertLoopbackEndpoint(httpBaseUrl, 'Demo ERP verification endpoint');
  const base = httpBaseUrl.replace(/\/+$/, '');

  return {
    async getVisitByBusinessId(businessId: string): Promise<ErpVisitLookupRecord | null> {
      const res = await loopbackHttpRequest({
        method: 'GET',
        url: `${base}/api/visits/${encodeURIComponent(businessId)}`,
        timeoutMs,
      });
      if (res.statusCode === 404) {
        return null;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`Demo ERP GET lookup failed with HTTP ${res.statusCode}`);
      }
      const parsed = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
      const recordObj =
        parsed.record && typeof parsed.record === 'object'
          ? (parsed.record as Record<string, unknown>)
          : parsed;

      const fieldsRaw = recordObj.fields;
      const fields: Record<string, string> = {};
      if (fieldsRaw && typeof fieldsRaw === 'object' && !Array.isArray(fieldsRaw)) {
        for (const [k, v] of Object.entries(fieldsRaw as Record<string, unknown>)) {
          fields[k] = typeof v === 'string' ? v : String(v);
        }
      }

      const rawCount =
        typeof parsed.commitCount === 'number'
          ? parsed.commitCount
          : typeof recordObj.commitCount === 'number'
            ? recordObj.commitCount
            : typeof parsed.writeCount === 'number'
              ? parsed.writeCount
              : typeof recordObj.writeCount === 'number'
                ? recordObj.writeCount
                : 1;

      return {
        businessId: String(recordObj.businessId ?? businessId),
        companyId: String(recordObj.companyId ?? ''),
        idempotencyKey:
          typeof recordObj.idempotencyKey === 'string' ? recordObj.idempotencyKey : undefined,
        version:
          typeof recordObj.version === 'string' || typeof recordObj.version === 'number'
            ? recordObj.version
            : undefined,
        fields,
        commitCount: rawCount,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// DeliveryStagingManager
// ---------------------------------------------------------------------------

export class DeliveryStagingManager {
  private readonly stagingDir: string;
  private readonly statePath: string;
  private readonly frozenDir: string;
  private readonly endpoints?: ExitManifestEndpoints;
  private readonly operationLog?: DeliveryOperationLogAdapter;
  private readonly attachmentAuditor?: CleanAttachmentAuditor;
  private readonly templateMapping?: TemplateColumnMapping;
  private readonly smtpAdapter?: SmtpDispatchAdapter;
  private readonly smtpVerifier?: SmtpVerificationClient;
  private readonly erpAdapter?: ErpDispatchAdapter;
  private readonly erpVerifier?: ErpVerificationClient;
  private readonly originalVersionRetentionMs?: number;
  private readonly now: () => number;

  private items = new Map<string, DeliveryItemRecord>();
  private replyCandidates = new Map<string, IncomingReplyCandidate>();
  private attachmentRevisions = new Map<string, number>();
  private usedTxIds = new Set<string>();
  private usedExternalRefs = new Set<string>();
  private expiredOriginalItemIds = new Set<string>();
  private readonly inFlightDispatches = new Set<string>();

  constructor(options: DeliveryStagingManagerOptions = {}) {
    const rawDir = options.stagingDir ?? DEFAULT_DELIVERY_STAGING_DIR;
    assertNotCachesPath(rawDir);

    this.stagingDir = ensurePrivateUserDir(rawDir);
    this.frozenDir = ensurePrivateUserDir(path.join(this.stagingDir, 'frozen-attachments'));
    this.statePath = path.join(this.stagingDir, 'state.json');

    if (options.endpoints?.smtpEndpoint) {
      assertLoopbackEndpoint(options.endpoints.smtpEndpoint, 'SMTP controlled exit endpoint');
    }
    if (options.endpoints?.erpEndpoint) {
      assertLoopbackEndpoint(options.endpoints.erpEndpoint, 'ERP controlled exit endpoint');
    }

    this.endpoints = options.endpoints;
    this.now = options.now ?? (() => Date.now());
    this.operationLog =
      options.operationLog === undefined
        ? new DurableOperationLog({
            logDir: path.join(this.stagingDir, 'operation-log'),
            now: this.now,
          })
        : options.operationLog ?? undefined;
    this.attachmentAuditor =
      options.attachmentAuditor === undefined
        ? auditCleanWorkbook
        : options.attachmentAuditor ?? undefined;
    this.templateMapping = options.templateMapping;
    this.smtpAdapter = options.smtpAdapter;
    this.smtpVerifier = options.smtpVerifier;
    this.erpAdapter = options.erpAdapter;
    this.erpVerifier = options.erpVerifier;
    this.originalVersionRetentionMs = options.originalVersionRetentionMs;

    this.loadFromDisk();
  }

  getOperationLog(): DeliveryOperationLogAdapter | undefined {
    return this.operationLog;
  }

  getStagingDir(): string {
    return this.stagingDir;
  }

  getStatePath(): string {
    return this.statePath;
  }

  getFrozenAttachmentsDir(): string {
    return this.frozenDir;
  }

  getExitManifest(): DeliveryExitManifest {
    return getExitManifest(this.endpoints);
  }

  // -------------------------------------------------------------------------
  // Persistence (CoW persist-first, atomic 0o600, strict validation)
  // -------------------------------------------------------------------------

  private loadFromDisk(): void {
    let rawBuf: Buffer;
    try {
      rawBuf = readRegularFileStrict(this.statePath, true);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBuf.toString('utf8'));
    } catch (err) {
      throw new DeliveryStagingError(
        'INVALID_STORE',
        `Corrupt delivery-staging state JSON at ${this.statePath}: ${(err as Error).message}`,
      );
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DeliveryStagingError('INVALID_STORE', `Invalid state root at ${this.statePath}`);
    }
    const obj = parsed as Partial<PersistedDeliveryStagingState>;
    if (obj.version !== 1 || !Array.isArray(obj.items) || !Array.isArray(obj.replyCandidates)) {
      throw new DeliveryStagingError(
        'INVALID_STORE',
        `Invalid delivery-staging schema version or arrays at ${this.statePath}`,
      );
    }

    const nextItems = new Map<string, DeliveryItemRecord>();
    for (const rawItem of obj.items) {
      if (!rawItem || typeof rawItem !== 'object' || !rawItem.itemId) {
        throw new DeliveryStagingError('INVALID_STORE', 'Corrupt item entry in delivery state');
      }
      if (!VALID_ITEM_STATUSES.has(rawItem.status) || !VALID_EVIDENCE_LEVELS.has(rawItem.evidenceLevel)) {
        throw new DeliveryStagingError(
          'INVALID_STORE',
          `Invalid status/evidenceLevel for item ${rawItem.itemId}`,
        );
      }
      const cloned = cloneRecord(rawItem);
      // Enforce red-line invariants on reload (never allow out-of-scope or unverified in batch select-all).
      if (!isControlledExitChannel(cloned.channel)) {
        cloned.status = 'out_of_preview_scope';
        cloned.allowBatchSelectAll = false;
        cloned.approvalAnchor = undefined;
      } else {
        cloned.allowBatchSelectAll = cloned.evidenceLevel === 'independently_verified';
      }
      nextItems.set(cloned.itemId, cloned);
    }

    const nextCandidates = new Map<string, IncomingReplyCandidate>();
    for (const rawCand of obj.replyCandidates) {
      if (!rawCand || typeof rawCand !== 'object' || !rawCand.candidateId) {
        throw new DeliveryStagingError('INVALID_STORE', 'Corrupt reply candidate in delivery state');
      }
      const cloned = cloneRecord(rawCand);
      cloned.autoTriggersSend = false;
      cloned.autoTriggersErpWrite = false;
      nextCandidates.set(cloned.candidateId, cloned);
    }

    const nextRevisions = new Map<string, number>();
    if (obj.attachmentRevisions && typeof obj.attachmentRevisions === 'object') {
      for (const [k, v] of Object.entries(obj.attachmentRevisions)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          nextRevisions.set(k, Math.floor(v));
        }
      }
    }

    this.items = nextItems;
    this.replyCandidates = nextCandidates;
    this.attachmentRevisions = nextRevisions;
    this.usedTxIds = new Set(Array.isArray(obj.usedTxIds) ? obj.usedTxIds : []);
    this.usedExternalRefs = new Set(Array.isArray(obj.usedExternalRefs) ? obj.usedExternalRefs : []);
    this.expiredOriginalItemIds = new Set(
      Array.isArray(obj.expiredOriginalItemIds) ? obj.expiredOriginalItemIds : [],
    );
  }

  private buildSnapshot(overrides?: {
    items?: Map<string, DeliveryItemRecord>;
    replyCandidates?: Map<string, IncomingReplyCandidate>;
    attachmentRevisions?: Map<string, number>;
    usedTxIds?: Set<string>;
    usedExternalRefs?: Set<string>;
    expiredOriginalItemIds?: Set<string>;
  }): PersistedDeliveryStagingState {
    const itemsMap = overrides?.items ?? this.items;
    const candidatesMap = overrides?.replyCandidates ?? this.replyCandidates;
    const revMap = overrides?.attachmentRevisions ?? this.attachmentRevisions;
    const txSet = overrides?.usedTxIds ?? this.usedTxIds;
    const extSet = overrides?.usedExternalRefs ?? this.usedExternalRefs;
    const expSet = overrides?.expiredOriginalItemIds ?? this.expiredOriginalItemIds;

    const attachmentRevisions: Record<string, number> = {};
    for (const [k, v] of revMap.entries()) {
      attachmentRevisions[k] = v;
    }

    return {
      version: 1,
      items: Array.from(itemsMap.values()).map((it) => cloneRecord(it)),
      replyCandidates: Array.from(candidatesMap.values()).map((c) => cloneRecord(c)),
      attachmentRevisions,
      usedTxIds: Array.from(txSet.values()).sort(),
      usedExternalRefs: Array.from(extSet.values()).sort(),
      expiredOriginalItemIds: Array.from(expSet.values()).sort(),
    };
  }

  private persistState(snapshot: PersistedDeliveryStagingState): void {
    const buf = Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    if (buf.length > MAX_DELIVERY_STATE_BYTES) {
      throw new DeliveryStagingError(
        'INVALID_STORE',
        `Delivery staging state exceeds ${MAX_DELIVERY_STATE_BYTES} bytes`,
      );
    }
    writeBufferAtomic0600(this.statePath, buf, 'delivery-staging');
  }

  private commitItemsMutation(
    mutatedItems: Map<string, DeliveryItemRecord>,
    extra?: {
      attachmentRevisions?: Map<string, number>;
      usedTxIds?: Set<string>;
      usedExternalRefs?: Set<string>;
      expiredOriginalItemIds?: Set<string>;
    },
  ): void {
    const snapshot = this.buildSnapshot({
      items: mutatedItems,
      attachmentRevisions: extra?.attachmentRevisions,
      usedTxIds: extra?.usedTxIds,
      usedExternalRefs: extra?.usedExternalRefs,
      expiredOriginalItemIds: extra?.expiredOriginalItemIds,
    });
    // Persist FIRST (CoW): if disk write fails, in-memory state stays untouched.
    this.persistState(snapshot);
    this.items = mutatedItems;
    if (extra?.attachmentRevisions) this.attachmentRevisions = extra.attachmentRevisions;
    if (extra?.usedTxIds) this.usedTxIds = extra.usedTxIds;
    if (extra?.usedExternalRefs) this.usedExternalRefs = extra.usedExternalRefs;
    if (extra?.expiredOriginalItemIds) this.expiredOriginalItemIds = extra.expiredOriginalItemIds;
  }

  private commitCandidatesMutation(mutatedCandidates: Map<string, IncomingReplyCandidate>): void {
    const snapshot = this.buildSnapshot({ replyCandidates: mutatedCandidates });
    this.persistState(snapshot);
    this.replyCandidates = mutatedCandidates;
  }

  // -------------------------------------------------------------------------
  // Freezing & Verifying Frozen Attachments
  // -------------------------------------------------------------------------

  private freezeAttachments(
    itemId: string,
    itemCompanyId: string,
    rev: number,
    inputs: DeliveryAttachmentInput[],
  ): DeliveryFrozenAttachment[] {
    const frozen: DeliveryFrozenAttachment[] = [];

    for (let idx = 0; idx < inputs.length; idx++) {
      const input = inputs[idx];
      if (!input) continue;
      if (!input.filename || !input.filename.trim()) {
        throw new DeliveryStagingError('INVALID_INPUT', 'Attachment filename is required');
      }
      if (!input.contentType || !input.contentType.trim()) {
        throw new DeliveryStagingError('INVALID_INPUT', 'Attachment contentType is required');
      }
      if (!input.companyId || !input.companyId.trim()) {
        throw new DeliveryStagingError('INVALID_INPUT', 'Attachment companyId is required');
      }
      if (input.companyId !== itemCompanyId) {
        throw new DeliveryStagingError(
          'ATTACHMENT_NOT_CLEAN',
          `Attachment "${input.filename}" belongs to company "${input.companyId}", refusing to attach to email for company "${itemCompanyId}"`,
        );
      }
      if (input.sourcePath && input.content) {
        throw new DeliveryStagingError(
          'INVALID_INPUT',
          `Attachment "${input.filename}" must specify either sourcePath or content, not both`,
        );
      }

      let rawBytes: Buffer;
      if (input.content) {
        rawBytes = Buffer.from(input.content);
      } else if (input.sourcePath) {
        rawBytes = readRegularFileStrict(input.sourcePath, false);
      } else {
        throw new DeliveryStagingError(
          'INVALID_INPUT',
          `Attachment "${input.filename}" requires sourcePath or content`,
        );
      }

      const sha256 = sha256Buffer(rawBytes);
      const safeItem = sanitizeSafeFileSegment(itemId, 32);
      const safeName = sanitizeSafeFileSegment(input.filename, 64);
      const frozenName = `${safeItem}-v${rev}-${idx}-${sha256.slice(0, 12)}-${safeName}`;
      const frozenPath = path.join(this.frozenDir, frozenName);

      writeBufferAtomic0600(frozenPath, rawBytes, 'frozen-att');

      let clonedPageMap: Record<string, SpreadsheetIdentityKey> | undefined;
      if (input.pageToObjectMap) {
        clonedPageMap = {};
        for (const [pageKey, obj] of Object.entries(input.pageToObjectMap)) {
          clonedPageMap[String(pageKey)] = {
            visitId: String(obj.visitId),
            companyId: String(obj.companyId),
          };
        }
      }

      frozen.push({
        filename: input.filename.trim(),
        contentType: input.contentType.trim(),
        frozenPath,
        sha256,
        byteLength: rawBytes.length,
        companyId: input.companyId.trim(),
        allowedFields: normalizeStringList(input.allowedFields),
        ...(clonedPageMap ? { pageToObjectMap: clonedPageMap } : {}),
      });
    }

    return frozen;
  }

  /**
   * Reads a frozen attachment from its immutable private path and verifies SHA-256 + byteLength.
   * Used identically by BOTH `previewItem` and `dispatchItem`.
   */
  private readAndVerifyFrozenAttachment(att: DeliveryFrozenAttachment): Buffer {
    const resolvedFrozen = path.resolve(att.frozenPath);
    const rel = path.relative(this.frozenDir, resolvedFrozen);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new DeliveryStagingError(
        'FROZEN_ATTACHMENT_TAMPERED',
        `Frozen attachment path escapes private frozen directory: ${att.frozenPath}`,
      );
    }

    let bytes: Buffer;
    try {
      bytes = readRegularFileStrict(resolvedFrozen, true);
    } catch (err) {
      throw new DeliveryStagingError(
        'FROZEN_ATTACHMENT_TAMPERED',
        `Unable to read frozen attachment "${att.filename}": ${(err as Error).message}`,
      );
    }

    const actualSha = sha256Buffer(bytes);
    if (bytes.length !== att.byteLength || actualSha !== att.sha256) {
      throw new DeliveryStagingError(
        'FROZEN_ATTACHMENT_TAMPERED',
        `Frozen attachment "${att.filename}" digest/size mismatch (expected ${att.sha256}/${att.byteLength}, got ${actualSha}/${bytes.length})`,
      );
    }
    return bytes;
  }

  private runCleanAttachmentAudit(
    att: DeliveryFrozenAttachment,
    itemCompanyId: string,
  ): CleanWorkbookAuditResult | undefined {
    if (att.companyId !== itemCompanyId) {
      return {
        clean: false,
        reasons: ['leaked_company_row'],
        details: [`Attachment companyId (${att.companyId}) !== email companyId (${itemCompanyId})`],
        rowCount: 0,
        headers: [],
        sha256: att.sha256,
      };
    }

    const needsSpreadsheetAudit = isSpreadsheetAttachment(att);
    if (!needsSpreadsheetAudit && !this.attachmentAuditor) {
      return undefined;
    }

    if (!this.attachmentAuditor) {
      throw new DeliveryStagingError(
        'ATTACHMENT_AUDIT_UNAVAILABLE',
        `Clean workbook auditor is required before dispatching spreadsheet attachment "${att.filename}"`,
      );
    }

    const audit = this.attachmentAuditor(att.frozenPath, {
      expectedCompanyId: itemCompanyId,
      allowedCanonicalColumns: att.allowedFields,
      mapping: this.templateMapping,
    });

    if (audit.sha256 && audit.sha256 !== att.sha256) {
      throw new DeliveryStagingError(
        'FROZEN_ATTACHMENT_TAMPERED',
        `Audit SHA-256 (${audit.sha256}) does not match frozen attachment "${att.filename}" (${att.sha256})`,
      );
    }

    return audit;
  }

  /**
   * Independently runs the clean-attachment audit against all frozen attachments of an email item.
   */
  auditEmailAttachments(itemId: string): Array<{
    filename: string;
    frozenPath: string;
    audit: CleanWorkbookAuditResult;
  }> {
    const existing = this.requireItem(itemId);
    if (existing.channel !== 'test_smtp_host_adapter' || !existing.email) {
      throw new DeliveryStagingError('INVALID_INPUT', `Item "${itemId}" is not an email delivery item`);
    }
    const results: Array<{ filename: string; frozenPath: string; audit: CleanWorkbookAuditResult }> = [];
    for (const att of existing.email.attachments) {
      this.readAndVerifyFrozenAttachment(att);
      const audit = this.runCleanAttachmentAudit(att, existing.companyId);
      if (audit) {
        results.push({ filename: att.filename, frozenPath: att.frozenPath, audit });
      }
    }
    return results;
  }

  // -------------------------------------------------------------------------
  // Query Methods
  // -------------------------------------------------------------------------

  getItem(itemId: string): DeliveryItemRecord | undefined {
    const found = this.items.get(itemId);
    return found ? cloneRecord(found) : undefined;
  }

  listItems(filter?: {
    batchId?: string;
    channel?: DeliveryItemRecord['channel'];
    status?: DeliveryItemStatus;
    companyId?: string;
  }): DeliveryItemRecord[] {
    const out: DeliveryItemRecord[] = [];
    for (const item of this.items.values()) {
      if (filter?.batchId && item.batchId !== filter.batchId) continue;
      if (filter?.channel && item.channel !== filter.channel) continue;
      if (filter?.status && item.status !== filter.status) continue;
      if (filter?.companyId && item.companyId !== filter.companyId) continue;
      out.push(cloneRecord(item));
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.itemId.localeCompare(b.itemId));
  }

  getReplyCandidate(candidateId: string): IncomingReplyCandidate | undefined {
    const found = this.replyCandidates.get(candidateId);
    return found ? cloneRecord(found) : undefined;
  }

  listReplyCandidates(): IncomingReplyCandidate[] {
    return Array.from(this.replyCandidates.values())
      .map((c) => cloneRecord(c))
      .sort((a, b) => a.createdAt - b.createdAt || a.candidateId.localeCompare(b.candidateId));
  }

  // -------------------------------------------------------------------------
  // Staging Controlled & Out-of-Scope Items
  // -------------------------------------------------------------------------

  stageEmailItem(input: StageEmailItemInput): DeliveryItemRecord {
    if (!input.batchId?.trim() || !input.companyId?.trim() || !input.visitId?.trim()) {
      throw new DeliveryStagingError('INVALID_INPUT', 'batchId, companyId, and visitId are required');
    }
    if (!VALID_EVIDENCE_LEVELS.has(input.evidenceLevel)) {
      throw new DeliveryStagingError('INVALID_INPUT', `Invalid evidenceLevel: ${input.evidenceLevel}`);
    }
    const envelopeFrom = input.envelopeFrom?.trim();
    const envelopeTo = normalizeStringList(input.envelopeTo);
    if (!envelopeFrom || envelopeTo.length === 0) {
      throw new DeliveryStagingError('INVALID_INPUT', 'envelopeFrom and at least one envelopeTo are required');
    }

    const itemId = input.itemId?.trim() || `deliv_email_${crypto.randomBytes(6).toString('hex')}`;
    if (this.items.has(itemId)) {
      throw new DeliveryStagingError('INVALID_INPUT', `Delivery item already exists: ${itemId}`);
    }

    const messageId = formatMessageId(input.messageId, itemId);
    const extRef = `smtp:${normalizeMessageId(messageId)}`;
    if (this.usedExternalRefs.has(extRef)) {
      throw new DeliveryStagingError(
        'DUPLICATE_DISPATCH_BLOCKED',
        `Message-ID "${messageId}" was already dispatched previously; refusing replay`,
      );
    }

    const nextRev = (this.attachmentRevisions.get(itemId) ?? 0) + 1;
    const frozenAttachments = this.freezeAttachments(
      itemId,
      input.companyId.trim(),
      nextRev,
      input.attachments ?? [],
    );

    const cc = normalizeStringList(input.cc);
    const bcc = normalizeStringList(input.bcc);
    const email: DeliveryEmailPayload = {
      envelopeFrom,
      envelopeTo,
      ...(cc.length > 0 ? { cc } : {}),
      ...(bcc.length > 0 ? { bcc } : {}),
      subject: input.subject ?? '',
      bodyText: input.bodyText ?? '',
      messageId,
      attachments: frozenAttachments,
    };

    const sharedDependencyDigests = normalizeStringRecord(input.sharedDependencyDigests);
    const payloadSha256 = computeEmailPayloadSha256(
      input.companyId.trim(),
      input.visitId.trim(),
      email,
      sharedDependencyDigests,
    );

    const now = this.now();
    const record: DeliveryItemRecord = {
      version: 1,
      itemId,
      batchId: input.batchId.trim(),
      channel: 'test_smtp_host_adapter',
      status: 'staged',
      companyId: input.companyId.trim(),
      visitId: input.visitId.trim(),
      evidenceLevel: input.evidenceLevel,
      ...(input.evidenceNotes ? { evidenceNotes: input.evidenceNotes } : {}),
      // Red line: ONLY independently_verified items may enter batch select-all.
      allowBatchSelectAll: input.evidenceLevel === 'independently_verified',
      payloadSha256,
      email,
      ...(sharedDependencyDigests ? { sharedDependencyDigests } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const nextItems = new Map(this.items);
    nextItems.set(itemId, record);
    const nextRevs = new Map(this.attachmentRevisions);
    nextRevs.set(itemId, nextRev);

    this.commitItemsMutation(nextItems, { attachmentRevisions: nextRevs });
    return cloneRecord(record);
  }

  stageErpItem(input: StageErpItemInput): DeliveryItemRecord {
    if (!input.batchId?.trim() || !input.companyId?.trim() || !input.visitId?.trim()) {
      throw new DeliveryStagingError('INVALID_INPUT', 'batchId, companyId, and visitId are required');
    }
    if (!VALID_EVIDENCE_LEVELS.has(input.evidenceLevel)) {
      throw new DeliveryStagingError('INVALID_INPUT', `Invalid evidenceLevel: ${input.evidenceLevel}`);
    }
    if (!input.businessId?.trim() || !input.environment?.trim()) {
      throw new DeliveryStagingError('INVALID_INPUT', 'environment and businessId are required');
    }
    assertLoopbackEndpoint(input.endpointUrl, 'Demo ERP endpointUrl');

    const itemId = input.itemId?.trim() || `deliv_erp_${crypto.randomBytes(6).toString('hex')}`;
    if (this.items.has(itemId)) {
      throw new DeliveryStagingError('INVALID_INPUT', `Delivery item already exists: ${itemId}`);
    }

    const idempotencyKey =
      input.idempotencyKey?.trim() ||
      `idem_${input.businessId.trim()}_${itemId}_${crypto.randomBytes(4).toString('hex')}`;

    const extRef = `erp:${input.businessId.trim()}:${idempotencyKey}`;
    if (this.usedExternalRefs.has(extRef)) {
      throw new DeliveryStagingError(
        'DUPLICATE_DISPATCH_BLOCKED',
        `ERP idempotencyKey "${idempotencyKey}" for businessId "${input.businessId}" was already dispatched; refusing replay`,
      );
    }

    const fieldsToWrite = normalizeStringRecord(input.fieldsToWrite) ?? {};
    const erp: DeliveryErpPayload = {
      environment: input.environment.trim(),
      endpointUrl: input.endpointUrl.trim(),
      businessId: input.businessId.trim(),
      companyId: input.companyId.trim(),
      idempotencyKey,
      ...(input.targetRecordVersion ? { targetRecordVersion: input.targetRecordVersion } : {}),
      fieldsToWrite,
    };

    const sharedDependencyDigests = normalizeStringRecord(input.sharedDependencyDigests);
    const payloadSha256 = computeErpPayloadSha256(
      input.companyId.trim(),
      input.visitId.trim(),
      erp,
      sharedDependencyDigests,
    );

    const now = this.now();
    const record: DeliveryItemRecord = {
      version: 1,
      itemId,
      batchId: input.batchId.trim(),
      channel: 'demo_erp_host_adapter',
      status: 'staged',
      companyId: input.companyId.trim(),
      visitId: input.visitId.trim(),
      evidenceLevel: input.evidenceLevel,
      ...(input.evidenceNotes ? { evidenceNotes: input.evidenceNotes } : {}),
      allowBatchSelectAll: input.evidenceLevel === 'independently_verified',
      payloadSha256,
      erp,
      ...(sharedDependencyDigests ? { sharedDependencyDigests } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const nextItems = new Map(this.items);
    nextItems.set(itemId, record);
    this.commitItemsMutation(nextItems);
    return cloneRecord(record);
  }

  /**
   * Records an action targeting any channel outside the controlled exit manifest.
   * Strictly marked `out_of_preview_scope` and permanently excluded from preview & batch release.
   */
  recordOutOfScopeAction(input: StageOutOfScopeItemInput): DeliveryItemRecord {
    if (!input.batchId?.trim() || !input.companyId?.trim() || !input.visitId?.trim()) {
      throw new DeliveryStagingError('INVALID_INPUT', 'batchId, companyId, and visitId are required');
    }
    if (isControlledExitChannel(input.channel)) {
      throw new DeliveryStagingError(
        'INVALID_INPUT',
        `Channel "${input.channel}" is a controlled exit; use stageEmailItem or stageErpItem instead`,
      );
    }

    const channel: OutOfScopeExitChannelId = isOutOfScopeExitChannel(input.channel)
      ? input.channel
      : 'vm_arbitrary_outbound';

    const itemId = input.itemId?.trim() || `deliv_oos_${crypto.randomBytes(6).toString('hex')}`;
    if (this.items.has(itemId)) {
      throw new DeliveryStagingError('INVALID_INPUT', `Delivery item already exists: ${itemId}`);
    }

    const evidenceLevel: DeliveryEvidenceLevel =
      input.evidenceLevel && VALID_EVIDENCE_LEVELS.has(input.evidenceLevel)
        ? input.evidenceLevel
        : 'missing_evidence';

    const notesParts: string[] = ['不在预演范围（out_of_preview_scope），严禁标为已预演或进入批量放行'];
    if (input.channel !== channel) {
      notesParts.push(`未声明通道: ${input.channel}`);
    }
    if (input.description) {
      notesParts.push(input.description);
    }
    if (input.evidenceNotes) {
      notesParts.push(input.evidenceNotes);
    }

    const now = this.now();
    const record: DeliveryItemRecord = {
      version: 1,
      itemId,
      batchId: input.batchId.trim(),
      channel,
      status: 'out_of_preview_scope',
      companyId: input.companyId.trim(),
      visitId: input.visitId.trim(),
      evidenceLevel,
      evidenceNotes: notesParts.join('；'),
      allowBatchSelectAll: false,
      payloadSha256: computeDeliveryCanonicalDigest({
        channel: input.channel,
        companyId: input.companyId.trim(),
        visitId: input.visitId.trim(),
        outOfScope: true,
        description: input.description ?? null,
      }),
      createdAt: now,
      updatedAt: now,
    };

    const nextItems = new Map(this.items);
    nextItems.set(itemId, record);
    this.commitItemsMutation(nextItems);
    return cloneRecord(record);
  }

  // -------------------------------------------------------------------------
  // Mutations & Automatic Invalidation of Stale Approvals
  // -------------------------------------------------------------------------

  updateEmailItem(itemId: string, patch: UpdateEmailItemPatch): DeliveryMutationResult {
    const existing = this.requireItem(itemId);
    if (!isControlledExitChannel(existing.channel) || existing.status === 'out_of_preview_scope') {
      throw new DeliveryStagingError(
        'OUT_OF_PREVIEW_SCOPE',
        `Item "${itemId}" is out of preview scope and cannot be edited for preview/dispatch`,
      );
    }
    if (existing.channel !== 'test_smtp_host_adapter' || !existing.email) {
      throw new DeliveryStagingError('INVALID_INPUT', `Item "${itemId}" is not an email delivery item`);
    }
    if (IMMUTABLE_POST_DISPATCH_STATUSES.has(existing.status)) {
      throw new DeliveryStagingError(
        'ITEM_IMMUTABLE_AFTER_DISPATCH',
        `Item "${itemId}" is in post-dispatch state "${existing.status}" and cannot be modified or resent`,
      );
    }

    const updated = cloneRecord(existing);
    const nextRevs = new Map(this.attachmentRevisions);

    if (patch.envelopeFrom !== undefined) {
      const from = patch.envelopeFrom.trim();
      if (!from) throw new DeliveryStagingError('INVALID_INPUT', 'envelopeFrom cannot be empty');
      updated.email!.envelopeFrom = from;
    }
    if (patch.envelopeTo !== undefined) {
      const to = normalizeStringList(patch.envelopeTo);
      if (to.length === 0) {
        throw new DeliveryStagingError('INVALID_INPUT', 'envelopeTo must contain at least one recipient');
      }
      updated.email!.envelopeTo = to;
    }
    if (patch.cc !== undefined) {
      const cc = normalizeStringList(patch.cc);
      updated.email!.cc = cc.length > 0 ? cc : undefined;
    }
    if (patch.bcc !== undefined) {
      const bcc = normalizeStringList(patch.bcc);
      updated.email!.bcc = bcc.length > 0 ? bcc : undefined;
    }
    if (patch.subject !== undefined) {
      updated.email!.subject = patch.subject;
    }
    if (patch.bodyText !== undefined) {
      updated.email!.bodyText = patch.bodyText;
    }
    if (patch.attachments !== undefined) {
      const nextRev = (nextRevs.get(itemId) ?? 0) + 1;
      updated.email!.attachments = this.freezeAttachments(
        itemId,
        updated.companyId,
        nextRev,
        patch.attachments,
      );
      nextRevs.set(itemId, nextRev);
    }
    if (patch.evidenceLevel !== undefined) {
      if (!VALID_EVIDENCE_LEVELS.has(patch.evidenceLevel)) {
        throw new DeliveryStagingError('INVALID_INPUT', `Invalid evidenceLevel: ${patch.evidenceLevel}`);
      }
      updated.evidenceLevel = patch.evidenceLevel;
      updated.allowBatchSelectAll = patch.evidenceLevel === 'independently_verified';
    }
    if (patch.evidenceNotes !== undefined) {
      updated.evidenceNotes = patch.evidenceNotes || undefined;
    }
    if (patch.sharedDependencyDigests !== undefined) {
      updated.sharedDependencyDigests = normalizeStringRecord(patch.sharedDependencyDigests);
    }

    const newDigest = computeItemPayloadSha256(updated);
    const contentChanged =
      newDigest !== existing.payloadSha256 ||
      updated.evidenceLevel !== existing.evidenceLevel;

    let invalidatedApproval = false;
    let invalidatedPreview = false;

    if (contentChanged) {
      updated.payloadSha256 = newDigest;
      if (existing.status === 'approved') {
        updated.status = 'staged';
        updated.approvalAnchor = undefined;
        invalidatedApproval = true;
      } else if (existing.status === 'previewed') {
        updated.status = 'staged';
        updated.approvalAnchor = undefined;
        invalidatedPreview = true;
      }
    }

    updated.updatedAt = this.now();
    const nextItems = new Map(this.items);
    nextItems.set(itemId, updated);
    this.commitItemsMutation(nextItems, { attachmentRevisions: nextRevs });

    return {
      item: cloneRecord(updated),
      invalidatedApproval,
      invalidatedPreview,
    };
  }

  updateErpItem(itemId: string, patch: UpdateErpItemPatch): DeliveryMutationResult {
    const existing = this.requireItem(itemId);
    if (!isControlledExitChannel(existing.channel) || existing.status === 'out_of_preview_scope') {
      throw new DeliveryStagingError(
        'OUT_OF_PREVIEW_SCOPE',
        `Item "${itemId}" is out of preview scope`,
      );
    }
    if (existing.channel !== 'demo_erp_host_adapter' || !existing.erp) {
      throw new DeliveryStagingError('INVALID_INPUT', `Item "${itemId}" is not an ERP delivery item`);
    }
    if (IMMUTABLE_POST_DISPATCH_STATUSES.has(existing.status)) {
      throw new DeliveryStagingError(
        'ITEM_IMMUTABLE_AFTER_DISPATCH',
        `Item "${itemId}" is in post-dispatch state "${existing.status}" and cannot be modified or resent`,
      );
    }

    const updated = cloneRecord(existing);

    if (patch.environment !== undefined) {
      if (!patch.environment.trim()) {
        throw new DeliveryStagingError('INVALID_INPUT', 'environment cannot be empty');
      }
      updated.erp!.environment = patch.environment.trim();
    }
    if (patch.endpointUrl !== undefined) {
      assertLoopbackEndpoint(patch.endpointUrl, 'Demo ERP endpointUrl');
      updated.erp!.endpointUrl = patch.endpointUrl.trim();
    }
    if (patch.businessId !== undefined) {
      if (!patch.businessId.trim()) {
        throw new DeliveryStagingError('INVALID_INPUT', 'businessId cannot be empty');
      }
      updated.erp!.businessId = patch.businessId.trim();
    }
    if (patch.targetRecordVersion !== undefined) {
      updated.erp!.targetRecordVersion = patch.targetRecordVersion || undefined;
    }
    if (patch.fieldsToWrite !== undefined) {
      updated.erp!.fieldsToWrite = normalizeStringRecord(patch.fieldsToWrite) ?? {};
    }
    if (patch.evidenceLevel !== undefined) {
      if (!VALID_EVIDENCE_LEVELS.has(patch.evidenceLevel)) {
        throw new DeliveryStagingError('INVALID_INPUT', `Invalid evidenceLevel: ${patch.evidenceLevel}`);
      }
      updated.evidenceLevel = patch.evidenceLevel;
      updated.allowBatchSelectAll = patch.evidenceLevel === 'independently_verified';
    }
    if (patch.evidenceNotes !== undefined) {
      updated.evidenceNotes = patch.evidenceNotes || undefined;
    }
    if (patch.sharedDependencyDigests !== undefined) {
      updated.sharedDependencyDigests = normalizeStringRecord(patch.sharedDependencyDigests);
    }

    const newDigest = computeItemPayloadSha256(updated);
    const contentChanged =
      newDigest !== existing.payloadSha256 ||
      updated.evidenceLevel !== existing.evidenceLevel;

    let invalidatedApproval = false;
    let invalidatedPreview = false;

    if (contentChanged) {
      updated.payloadSha256 = newDigest;
      if (existing.status === 'approved') {
        updated.status = 'staged';
        updated.approvalAnchor = undefined;
        invalidatedApproval = true;
      } else if (existing.status === 'previewed') {
        updated.status = 'staged';
        updated.approvalAnchor = undefined;
        invalidatedPreview = true;
      }
    }

    updated.updatedAt = this.now();
    const nextItems = new Map(this.items);
    nextItems.set(itemId, updated);
    this.commitItemsMutation(nextItems);

    return {
      item: cloneRecord(updated),
      invalidatedApproval,
      invalidatedPreview,
    };
  }

  /**
   * Updates one or more shared dependency digests across all dependent staged/previewed/approved items.
   * Invalidates `previewed` / `approved` dependent items back to `staged` (clearing `approvalAnchor`),
   * while strictly leaving already-dispatched/completed items (`intent_saved`, `submitted`, `unknown`, `verified`)
   * untouched so they are NEVER resent with the batch!
   */
  updateSharedDependencies(updates: Record<string, string>): SharedDependencyUpdateReport {
    const cleanUpdates = normalizeStringRecord(updates) ?? {};
    const depKeys = Object.keys(cleanUpdates);

    const invalidatedItemIds: string[] = [];
    const updatedStagedItemIds: string[] = [];
    const untouchedCompletedItemIds: string[] = [];

    if (depKeys.length === 0) {
      return {
        updatedDependencies: cleanUpdates,
        invalidatedItemIds,
        updatedStagedItemIds,
        untouchedCompletedItemIds,
      };
    }

    const now = this.now();
    const nextItems = new Map<string, DeliveryItemRecord>();
    let anyChanged = false;

    for (const [id, existing] of this.items.entries()) {
      const deps = existing.sharedDependencyDigests;
      const matchesAnyDep = deps && depKeys.some((k) => Object.prototype.hasOwnProperty.call(deps, k));

      if (!matchesAnyDep) {
        nextItems.set(id, existing);
        continue;
      }

      const actuallyDiffers = depKeys.some(
        (k) => Object.prototype.hasOwnProperty.call(deps!, k) && deps![k] !== cleanUpdates[k],
      );
      if (!actuallyDiffers) {
        nextItems.set(id, existing);
        continue;
      }

      // Already-dispatched / completed items MUST NOT be invalidated or resent!
      if (IMMUTABLE_POST_DISPATCH_STATUSES.has(existing.status)) {
        untouchedCompletedItemIds.push(id);
        nextItems.set(id, existing);
        continue;
      }

      if (existing.status === 'out_of_preview_scope' || !isControlledExitChannel(existing.channel)) {
        nextItems.set(id, existing);
        continue;
      }

      const updated = cloneRecord(existing);
      const mergedDeps = { ...(updated.sharedDependencyDigests ?? {}) };
      for (const k of depKeys) {
        const nextVal = cleanUpdates[k];
        if (nextVal !== undefined && Object.prototype.hasOwnProperty.call(mergedDeps, k)) {
          mergedDeps[k] = nextVal;
        }
      }
      updated.sharedDependencyDigests = normalizeStringRecord(mergedDeps);
      updated.payloadSha256 = computeItemPayloadSha256(updated);
      updated.updatedAt = now;

      if (existing.status === 'approved' || existing.status === 'previewed') {
        updated.status = 'staged';
        updated.approvalAnchor = undefined;
        invalidatedItemIds.push(id);
      } else {
        updatedStagedItemIds.push(id);
      }

      nextItems.set(id, updated);
      anyChanged = true;
    }

    if (anyChanged) {
      this.commitItemsMutation(nextItems);
    }

    return {
      updatedDependencies: cleanUpdates,
      invalidatedItemIds,
      updatedStagedItemIds,
      untouchedCompletedItemIds,
    };
  }

  updateSharedDependency(depKey: string, newDigest: string): SharedDependencyUpdateReport {
    return this.updateSharedDependencies({ [depKey]: newDigest });
  }

  // -------------------------------------------------------------------------
  // Preview (`staged -> previewed`) — Reads Frozen Payload Copy
  // -------------------------------------------------------------------------

  previewItem(itemId: string): DeliveryItemPreview {
    const existing = this.requireItem(itemId);

    if (!isControlledExitChannel(existing.channel) || existing.status === 'out_of_preview_scope') {
      throw new DeliveryStagingError(
        'OUT_OF_PREVIEW_SCOPE',
        `Channel "${existing.channel}" is outside the controlled exit manifest (out_of_preview_scope) and CANNOT be marked previewed`,
      );
    }

    if (existing.status !== 'staged' && existing.status !== 'previewed' && existing.status !== 'approved') {
      throw new DeliveryStagingError(
        'INVALID_TRANSITION',
        `Cannot preview item "${itemId}" in state "${existing.status}"`,
      );
    }

    let emailPreview: DeliveryItemPreview['emailPreview'];
    let erpPreview: DeliveryErpPayload | undefined;

    if (existing.channel === 'test_smtp_host_adapter' && existing.email) {
      const previewAttachments: DeliveryEmailPreviewAttachment[] = [];
      for (const att of existing.email.attachments) {
        // Strictly read & verify the immutable frozen copy (same bytes dispatch will send).
        this.readAndVerifyFrozenAttachment(att);

        let audit: CleanWorkbookAuditResult | undefined;
        if (this.attachmentAuditor) {
          audit = this.runCleanAttachmentAudit(att, existing.companyId);
        }

        previewAttachments.push({
          filename: att.filename,
          contentType: att.contentType,
          frozenPath: att.frozenPath,
          sha256: att.sha256,
          byteLength: att.byteLength,
          companyId: att.companyId,
          allowedFields: [...att.allowedFields],
          ...(att.pageToObjectMap ? { pageToObjectMap: cloneRecord(att.pageToObjectMap) } : {}),
          ...(audit ? { audit } : {}),
        });
      }

      emailPreview = {
        envelopeFrom: existing.email.envelopeFrom,
        envelopeTo: [...existing.email.envelopeTo],
        cc: [...(existing.email.cc ?? [])],
        bcc: [...(existing.email.bcc ?? [])],
        subject: existing.email.subject,
        bodyText: existing.email.bodyText,
        messageId: existing.email.messageId,
        attachments: previewAttachments,
      };
    } else if (existing.channel === 'demo_erp_host_adapter' && existing.erp) {
      erpPreview = cloneRecord(existing.erp);
    }

    const recomputedDigest = computeItemPayloadSha256(existing);
    if (recomputedDigest !== existing.payloadSha256) {
      throw new DeliveryStagingError(
        'APPROVAL_STALE',
        `Stored payloadSha256 drifted for item "${itemId}"`,
      );
    }

    let currentItem = existing;
    if (existing.status === 'staged') {
      const updated = cloneRecord(existing);
      updated.status = 'previewed';
      updated.updatedAt = this.now();
      const nextItems = new Map(this.items);
      nextItems.set(itemId, updated);
      this.commitItemsMutation(nextItems);
      currentItem = updated;
    }

    return {
      item: cloneRecord(currentItem),
      payloadSha256: currentItem.payloadSha256,
      canApproveViaBatchSelectAll:
        currentItem.allowBatchSelectAll && currentItem.evidenceLevel === 'independently_verified',
      requiresExplicitUnverifiedOverride: currentItem.evidenceLevel !== 'independently_verified',
      ...(emailPreview ? { emailPreview } : {}),
      ...(erpPreview ? { erpPreview } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Approval (`previewed -> approved`) & Batch Select-All Red Lines
  // -------------------------------------------------------------------------

  /**
   * Evaluates which items in a batch are eligible for Batch Select-All.
   * Strictly excludes any item with `evidenceLevel !== 'independently_verified'`,
   * any `out_of_preview_scope` item, any non-previewed item, and any completed item.
   */
  selectBatchForApproval(batchId: string): BatchSelectAllResult {
    const eligibleItemIds: string[] = [];
    const excluded: BatchSelectAllResult['excluded'] = [];

    for (const item of this.listItems({ batchId })) {
      if (!isControlledExitChannel(item.channel) || item.status === 'out_of_preview_scope') {
        excluded.push({
          itemId: item.itemId,
          status: item.status,
          channel: item.channel,
          evidenceLevel: item.evidenceLevel,
          reason: '不在预演范围（out_of_preview_scope），禁止进入批量放行',
        });
        continue;
      }

      if (item.evidenceLevel !== 'independently_verified' || !item.allowBatchSelectAll) {
        excluded.push({
          itemId: item.itemId,
          status: item.status,
          channel: item.channel,
          evidenceLevel: item.evidenceLevel,
          reason: `核实等级为 "${item.evidenceLevel}"（未独立核实），自动排除在批量全选之外；需补查原件或人工逐项显式确认`,
        });
        continue;
      }

      if (item.status !== 'previewed') {
        excluded.push({
          itemId: item.itemId,
          status: item.status,
          channel: item.channel,
          evidenceLevel: item.evidenceLevel,
          reason:
            item.status === 'staged'
              ? '尚未完成预览（staged），不能直接批准'
              : `当前状态为 "${item.status}"，不在待批准预览态`,
        });
        continue;
      }

      eligibleItemIds.push(item.itemId);
    }

    return { eligibleItemIds, excluded };
  }

  /**
   * Batch Select-All approval: approves ONLY `previewed` controlled-exit items with
   * `evidenceLevel === 'independently_verified'`. Automatically skips unverified,
   * out-of-scope, staged, and already-completed items.
   */
  approveBatchSelectedAll(
    batchId: string,
    opts: { scopeSummary: string; grantGeneration?: number },
  ): BatchApproveResult {
    const selection = this.selectBatchForApproval(batchId);
    const approvedItemIds: string[] = [];
    const skipped = [...selection.excluded];

    for (const itemId of selection.eligibleItemIds) {
      this.approveItem(itemId, {
        scopeSummary: opts.scopeSummary,
        grantGeneration: opts.grantGeneration,
      });
      approvedItemIds.push(itemId);
    }

    return { approvedItemIds, skipped };
  }

  /**
   * Individual item approval (`previewed -> approved`).
   * If `evidenceLevel !== 'independently_verified'`, requires `explicitOverrideUnverified: true`
   * AND strictly preserves `evidenceLevel` unchanged (NEVER upgrades to `independently_verified`).
   */
  approveItem(itemId: string, input: ApproveItemInput): DeliveryItemRecord {
    const existing = this.requireItem(itemId);

    if (!isControlledExitChannel(existing.channel) || existing.status === 'out_of_preview_scope') {
      throw new DeliveryStagingError(
        'OUT_OF_PREVIEW_SCOPE',
        `Channel "${existing.channel}" is out of preview scope and cannot be approved`,
      );
    }

    if (existing.status !== 'previewed') {
      throw new DeliveryStagingError(
        'INVALID_TRANSITION',
        `Item "${itemId}" must be in "previewed" state before approval (current: "${existing.status}")`,
      );
    }

    if (!input.scopeSummary || !input.scopeSummary.trim()) {
      throw new DeliveryStagingError('INVALID_INPUT', 'scopeSummary is required for approval');
    }

    // Re-verify frozen attachments and payload digest before sealing the approval anchor.
    if (existing.channel === 'test_smtp_host_adapter' && existing.email) {
      for (const att of existing.email.attachments) {
        this.readAndVerifyFrozenAttachment(att);
      }
    }
    const recomputedDigest = computeItemPayloadSha256(existing);
    if (recomputedDigest !== existing.payloadSha256) {
      throw new DeliveryStagingError(
        'APPROVAL_STALE',
        `Payload digest drifted for item "${itemId}" prior to approval`,
      );
    }
    if (input.expectedPayloadSha256 && input.expectedPayloadSha256 !== existing.payloadSha256) {
      throw new DeliveryStagingError(
        'APPROVAL_PAYLOAD_MISMATCH',
        `Approval payload digest mismatch for "${itemId}": expected ${input.expectedPayloadSha256}, current ${existing.payloadSha256}`,
      );
    }

    const isUnverified = existing.evidenceLevel !== 'independently_verified';
    if (isUnverified && input.explicitOverrideUnverified !== true) {
      throw new DeliveryStagingError(
        'UNVERIFIED_EVIDENCE_REQUIRES_EXPLICIT_OVERRIDE',
        `Item "${itemId}" has evidenceLevel "${existing.evidenceLevel}" and requires explicitOverrideUnverified: true for individual human approval`,
      );
    }

    const now = this.now();
    const anchor: DeliveryApprovalAnchor = {
      approvedAt: now,
      payloadSha256: existing.payloadSha256,
      scopeSummary: input.scopeSummary.trim(),
      ...(input.grantGeneration !== undefined ? { grantGeneration: input.grantGeneration } : {}),
      ...(isUnverified ? { explicitOverrideUnverified: true } : {}),
    };

    const updated = cloneRecord(existing);
    updated.status = 'approved';
    updated.approvalAnchor = anchor;
    // Four Red Lines: explicit human override NEVER upgrades evidenceLevel or allowBatchSelectAll!
    updated.evidenceLevel = existing.evidenceLevel;
    updated.allowBatchSelectAll = existing.evidenceLevel === 'independently_verified';
    updated.updatedAt = now;

    const nextItems = new Map(this.items);
    nextItems.set(itemId, updated);
    this.commitItemsMutation(nextItems);

    return cloneRecord(updated);
  }

  // -------------------------------------------------------------------------
  // Crash / Restart Reconciliation (Never Resends!)
  // -------------------------------------------------------------------------

  /**
   * Inspects persisted state + `DurableOperationLog` on startup/restart.
   * Any item left in `intent_saved` (interrupted near dispatch) or `approved` with an already-recorded
   * intent in `operationLog` is promoted to `unknown` so operators run independent verification
   * instead of ever granting a second send permit.
   */
  reconcileInterruptedDispatches(): ReconcileInterruptedReport {
    const checkedAt = this.now();
    const promotedToUnknown: string[] = [];
    const alreadySettled: string[] = [];
    const nextItems = new Map(this.items);
    const nextUsedTx = new Set(this.usedTxIds);
    const nextUsedExt = new Set(this.usedExternalRefs);
    let dirty = false;

    for (const [id, existing] of this.items.entries()) {
      if (this.inFlightDispatches.has(id)) continue;

      if (existing.status === 'verified' || existing.status === 'failed' || existing.status === 'submitted') {
        alreadySettled.push(id);
        continue;
      }

      if (existing.status === 'intent_saved') {
        const updated = cloneRecord(existing);
        updated.status = 'unknown';
        updated.failureReason =
          updated.failureReason ||
          '进程在发送窗口附近中断，已登记发送意图但未收到完整回执（结果未知），禁止自动重发，请独立查证';
        updated.updatedAt = checkedAt;
        nextItems.set(id, updated);
        if (updated.txId) nextUsedTx.add(updated.txId);
        nextUsedExt.add(buildExternalRef(updated));
        promotedToUnknown.push(id);
        dirty = true;
        continue;
      }

      if (existing.status === 'approved' && this.operationLog) {
        const deterministicTxId = this.computeDefaultTxId(existing);
        const existingIntent = this.operationLog.getIntent(deterministicTxId);
        if (existingIntent) {
          const updated = cloneRecord(existing);
          updated.txId = deterministicTxId;
          updated.status = 'unknown';
          updated.failureReason =
            '启动核对发现持久操作日志中已存在该项发送意图（本地状态落盘前中断），禁止重发，请独立查证';
          updated.updatedAt = checkedAt;
          nextItems.set(id, updated);
          nextUsedTx.add(deterministicTxId);
          nextUsedExt.add(buildExternalRef(updated));
          promotedToUnknown.push(id);
          dirty = true;
        }
      }
    }

    if (dirty) {
      this.commitItemsMutation(nextItems, {
        usedTxIds: nextUsedTx,
        usedExternalRefs: nextUsedExt,
      });
    }

    return { checkedAt, promotedToUnknown, alreadySettled };
  }

  private computeDefaultTxId(item: DeliveryItemRecord): string {
    const safeItemId = item.itemId.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 80);
    return `deliv_tx_${safeItemId}_${item.payloadSha256.slice(0, 16)}`;
  }

  // -------------------------------------------------------------------------
  // Dispatch (`approved -> intent_saved -> submitted | unknown | failed`)
  // -------------------------------------------------------------------------

  async dispatchItem(
    itemId: string,
    options: DispatchItemOptions = {},
  ): Promise<DispatchItemResult> {
    // 1. Synchronous in-flight concurrency gate (blocks double-clicks immediately before any await).
    if (this.inFlightDispatches.has(itemId)) {
      throw new DeliveryStagingError(
        'DUPLICATE_DISPATCH_BLOCKED',
        `Item "${itemId}" is already dispatching; double-click/concurrent send blocked`,
      );
    }

    const existing = this.requireItem(itemId);

    if (!isControlledExitChannel(existing.channel) || existing.status === 'out_of_preview_scope') {
      throw new DeliveryStagingError(
        'OUT_OF_PREVIEW_SCOPE',
        `Channel "${existing.channel}" is out of preview scope and cannot be dispatched`,
      );
    }

    // 2. Block any replay of already-dispatched / post-intent items.
    if (IMMUTABLE_POST_DISPATCH_STATUSES.has(existing.status)) {
      throw new DeliveryStagingError(
        'DUPLICATE_DISPATCH_BLOCKED',
        `Item "${itemId}" already entered state "${existing.status}" (txId=${existing.txId ?? 'none'}); refusing second send permit`,
      );
    }

    if (existing.status !== 'approved' || !existing.approvalAnchor) {
      throw new DeliveryStagingError(
        'INVALID_TRANSITION',
        `Item "${itemId}" must be in "approved" state before dispatch (current: "${existing.status}")`,
      );
    }

    // 3. Re-verify approval anchor against live payload digest & grant generation.
    const recomputedDigest = computeItemPayloadSha256(existing);
    if (
      recomputedDigest !== existing.payloadSha256 ||
      existing.approvalAnchor.payloadSha256 !== recomputedDigest
    ) {
      const invalidated = cloneRecord(existing);
      invalidated.status = 'staged';
      invalidated.approvalAnchor = undefined;
      invalidated.payloadSha256 = recomputedDigest;
      invalidated.updatedAt = this.now();
      const nextItems = new Map(this.items);
      nextItems.set(itemId, invalidated);
      this.commitItemsMutation(nextItems);
      throw new DeliveryStagingError(
        'APPROVAL_STALE',
        `Approval anchor for item "${itemId}" is stale; reset to staged for re-preview and re-approval`,
      );
    }

    if (
      options.currentGrantGeneration !== undefined &&
      existing.approvalAnchor.grantGeneration !== undefined &&
      options.currentGrantGeneration !== existing.approvalAnchor.grantGeneration
    ) {
      throw new DeliveryStagingError(
        'GRANT_GENERATION_MISMATCH',
        `Grant generation changed (approved=${existing.approvalAnchor.grantGeneration}, current=${options.currentGrantGeneration})`,
      );
    }

    // 4. Require durable operation log & host adapter BEFORE persisting intent.
    if (!this.operationLog) {
      throw new DeliveryStagingError(
        'OPERATION_LOG_REQUIRED',
        'DurableOperationLog adapter is required before dispatching any controlled exit item',
      );
    }
    if (existing.channel === 'test_smtp_host_adapter' && !this.smtpAdapter) {
      throw new DeliveryStagingError(
        'ADAPTER_NOT_CONFIGURED',
        'SMTP host dispatch adapter is not configured',
      );
    }
    if (existing.channel === 'demo_erp_host_adapter' && !this.erpAdapter) {
      throw new DeliveryStagingError(
        'ADAPTER_NOT_CONFIGURED',
        'Demo ERP host dispatch adapter is not configured',
      );
    }

    const txId = options.actionId?.trim() || this.computeDefaultTxId(existing);
    const externalRef = buildExternalRef(existing);
    const targetRef = buildTargetRef(existing);

    // 5. Persistent anti-replay checks (survives restarts, replays, and crashes between op-log and state.json).
    if (this.usedTxIds.has(txId) || this.usedExternalRefs.has(externalRef)) {
      throw new DeliveryStagingError(
        'DUPLICATE_DISPATCH_BLOCKED',
        `Replay blocked: txId "${txId}" or externalRef "${externalRef}" was already dispatched`,
      );
    }

    const priorOpIntent = this.operationLog.getIntent(txId);
    if (priorOpIntent) {
      // Crash window recovery: op-log recorded intent before state.json updated -> mark unknown & block resend!
      const recovered = cloneRecord(existing);
      recovered.txId = txId;
      recovered.status = 'unknown';
      recovered.failureReason =
        '检测到持久操作日志已存在相同发送意图，禁止重发；请先独立查证接收端结果';
      recovered.updatedAt = this.now();
      const nextItems = new Map(this.items);
      nextItems.set(itemId, recovered);
      const nextTx = new Set(this.usedTxIds);
      nextTx.add(txId);
      const nextExt = new Set(this.usedExternalRefs);
      nextExt.add(externalRef);
      this.commitItemsMutation(nextItems, { usedTxIds: nextTx, usedExternalRefs: nextExt });

      throw new DeliveryStagingError(
        'DUPLICATE_DISPATCH_BLOCKED',
        `Operation log already contains intent "${txId}" (status=${priorOpIntent.status}); refusing second send permit`,
      );
    }

    if (this.operationLog.isTargetLocked(targetRef)) {
      throw new DeliveryStagingError(
        'DUPLICATE_DISPATCH_BLOCKED',
        `Operation log target "${targetRef}" is indeterminate_locked; resolve/verify before any new action`,
      );
    }

    // 6. Read frozen attachments (EXACT same frozenPath as preview) & enforce clean attachment gate!
    const frozenAttachmentBuffers: Array<{
      filename: string;
      contentType: string;
      content: Buffer;
      frozen: DeliveryFrozenAttachment;
    }> = [];

    if (existing.channel === 'test_smtp_host_adapter' && existing.email) {
      for (const att of existing.email.attachments) {
        const bytes = this.readAndVerifyFrozenAttachment(att);
        const audit = this.runCleanAttachmentAudit(att, existing.companyId);
        if (audit && !audit.clean) {
          throw new DeliveryStagingError(
            'ATTACHMENT_NOT_CLEAN',
            `Blocked dispatch of "${itemId}": attachment "${att.filename}" failed clean audit (${audit.reasons.join(', ')}): ${audit.details.join('; ')}`,
            {
              itemId,
              filename: att.filename,
              reasons: audit.reasons,
              details: audit.details,
            },
          );
        }
        frozenAttachmentBuffers.push({
          filename: att.filename,
          contentType: att.contentType,
          content: bytes,
          frozen: att,
        });
      }
    } else if (existing.channel === 'demo_erp_host_adapter' && existing.erp) {
      assertLoopbackEndpoint(existing.erp.endpointUrl, 'Demo ERP endpointUrl');
    }

    // Acquire synchronous in-flight lock NOW before persisting intent & invoking async adapter.
    this.inFlightDispatches.add(itemId);

    try {
      // 7. Persist intent into DurableOperationLog BEFORE any external side effect!
      const rawIntentEvidence = JSON.stringify({
        itemId: existing.itemId,
        batchId: existing.batchId,
        channel: existing.channel,
        companyId: existing.companyId,
        visitId: existing.visitId,
        evidenceLevel: existing.evidenceLevel,
        approvalAnchor: existing.approvalAnchor,
        ...(existing.email
          ? {
              messageId: existing.email.messageId,
              envelopeTo: existing.email.envelopeTo,
              attachments: existing.email.attachments.map((a) => ({
                filename: a.filename,
                frozenPath: a.frozenPath,
                sha256: a.sha256,
                byteLength: a.byteLength,
                pageToObjectMap: a.pageToObjectMap,
              })),
            }
          : {}),
        ...(existing.erp
          ? {
              businessId: existing.erp.businessId,
              idempotencyKey: existing.erp.idempotencyKey,
              environment: existing.erp.environment,
            }
          : {}),
      });
      const intentEvidence =
        rawIntentEvidence.length <= 2048 ? rawIntentEvidence : rawIntentEvidence.slice(0, 2048);

      try {
        this.operationLog.recordIntent({
          txId,
          kind: 'delivery_dispatch',
          payloadDigest: existing.payloadSha256,
          targetRef,
          selectedObjects: [
            {
              visitId: existing.visitId,
              companyId: existing.companyId,
              ...(existing.erp ? { fields: Object.keys(existing.erp.fieldsToWrite).sort() } : {}),
            },
          ],
          expectedGrantGeneration: existing.approvalAnchor.grantGeneration,
          viewsToBackfill: ['delivery_manifest'],
          externalRef,
          evidence: intentEvidence,
        });
      } catch (err) {
        // Guardrail 1: if persisting send intent fails, STOP IMMEDIATELY — zero external dispatch!
        throw new DeliveryStagingError(
          'INTENT_PERSIST_FAILED',
          `Failed to persist send intent for "${itemId}" in DurableOperationLog; dispatch aborted: ${(err as Error).message}`,
        );
      }

      // 8. Persist `intent_saved` + txId + externalRef locally BEFORE touching network.
      const intentSavedItem = cloneRecord(existing);
      intentSavedItem.status = 'intent_saved';
      intentSavedItem.txId = txId;
      intentSavedItem.updatedAt = this.now();

      const nextItemsIntent = new Map(this.items);
      nextItemsIntent.set(itemId, intentSavedItem);
      const nextUsedTx = new Set(this.usedTxIds);
      nextUsedTx.add(txId);
      const nextUsedExt = new Set(this.usedExternalRefs);
      nextUsedExt.add(externalRef);

      this.commitItemsMutation(nextItemsIntent, {
        usedTxIds: nextUsedTx,
        usedExternalRefs: nextUsedExt,
      });

      this.operationLog.markPublishing?.(txId);

      // 9. Execute host adapter (SMTP or Demo ERP).
      if (existing.channel === 'test_smtp_host_adapter' && existing.email) {
        return await this.executeSmtpDispatch(intentSavedItem, txId, frozenAttachmentBuffers);
      }
      if (existing.channel === 'demo_erp_host_adapter' && existing.erp) {
        return await this.executeErpDispatch(intentSavedItem, txId);
      }

      throw new DeliveryStagingError('INVALID_INPUT', `Unsupported controlled channel: ${existing.channel}`);
    } finally {
      this.inFlightDispatches.delete(itemId);
    }
  }

  private async executeSmtpDispatch(
    intentSavedItem: DeliveryItemRecord,
    txId: string,
    attachments: Array<{
      filename: string;
      contentType: string;
      content: Buffer;
    }>,
  ): Promise<DispatchItemResult> {
    const email = intentSavedItem.email!;
    try {
      const result = await this.smtpAdapter!.sendMail({
        envelopeFrom: email.envelopeFrom,
        envelopeTo: [...email.envelopeTo],
        ...(email.cc ? { cc: [...email.cc] } : {}),
        ...(email.bcc ? { bcc: [...email.bcc] } : {}),
        subject: email.subject,
        bodyText: email.bodyText,
        messageId: email.messageId,
        attachments: attachments.map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          content: a.content,
        })),
      });

      if (result.accepted) {
        const now = this.now();
        const updated = cloneRecord(intentSavedItem);
        // SMTP acceptance ONLY transitions to `submitted` ("服务已接受"), NEVER directly to `verified`!
        updated.status = 'submitted';
        updated.submittedAt = now;
        updated.serverReceipt = result.serverReceipt;
        updated.updatedAt = now;

        const nextItems = new Map(this.items);
        nextItems.set(updated.itemId, updated);
        this.commitItemsMutation(nextItems);
        this.operationLog?.markPublished?.(txId, result.serverReceipt);

        return {
          item: cloneRecord(updated),
          txId,
          status: 'submitted',
          serverReceipt: result.serverReceipt,
          statusSummary: '服务已接受（submitted），尚待从收件箱独立读回核对附件原文',
        };
      }

      if (result.effectProvenAbsent === true) {
        const reason = result.errorMessage || `SMTP rejected before acceptance: ${result.serverReceipt}`;
        return this.markDispatchFailed(intentSavedItem, txId, reason);
      }

      const reason =
        result.errorMessage || `SMTP response ambiguous (${result.serverReceipt}); result unknown`;
      return this.markDispatchUnknown(intentSavedItem, txId, reason);
    } catch (err) {
      const provenAbsent = Boolean(
        err && typeof err === 'object' && (err as { effectProvenAbsent?: boolean }).effectProvenAbsent === true,
      );
      const errMsg = err instanceof Error ? err.message : String(err);
      if (provenAbsent) {
        return this.markDispatchFailed(intentSavedItem, txId, errMsg);
      }
      return this.markDispatchUnknown(intentSavedItem, txId, errMsg);
    }
  }

  private async executeErpDispatch(
    intentSavedItem: DeliveryItemRecord,
    txId: string,
  ): Promise<DispatchItemResult> {
    const erp = intentSavedItem.erp!;
    try {
      const result = await this.erpAdapter!.writeVisit({
        environment: erp.environment,
        endpointUrl: erp.endpointUrl,
        businessId: erp.businessId,
        companyId: erp.companyId,
        idempotencyKey: erp.idempotencyKey,
        targetRecordVersion: erp.targetRecordVersion,
        fields: { ...erp.fieldsToWrite },
      });

      if (result.accepted) {
        const now = this.now();
        const updated = cloneRecord(intentSavedItem);
        updated.status = 'submitted';
        updated.submittedAt = now;
        updated.serverReceipt = result.serverReceipt;
        updated.updatedAt = now;

        const nextItems = new Map(this.items);
        nextItems.set(updated.itemId, updated);
        this.commitItemsMutation(nextItems);
        this.operationLog?.markPublished?.(txId, result.serverReceipt);

        return {
          item: cloneRecord(updated),
          txId,
          status: 'submitted',
          serverReceipt: result.serverReceipt,
          statusSummary: 'ERP 服务已接受（submitted），尚待按业务 ID 独立查询核对字段与入账条数',
        };
      }

      if (result.effectProvenAbsent === true) {
        const reason = result.errorMessage || `ERP rejected before commit: ${result.serverReceipt}`;
        return this.markDispatchFailed(intentSavedItem, txId, reason);
      }

      const reason =
        result.errorMessage || `ERP response ambiguous (${result.serverReceipt}); result unknown`;
      return this.markDispatchUnknown(intentSavedItem, txId, reason);
    } catch (err) {
      const provenAbsent = Boolean(
        err && typeof err === 'object' && (err as { effectProvenAbsent?: boolean }).effectProvenAbsent === true,
      );
      const errMsg = err instanceof Error ? err.message : String(err);
      if (provenAbsent) {
        return this.markDispatchFailed(intentSavedItem, txId, errMsg);
      }
      return this.markDispatchUnknown(intentSavedItem, txId, errMsg);
    }
  }

  private markDispatchUnknown(
    intentSavedItem: DeliveryItemRecord,
    txId: string,
    rawReason: string,
  ): DispatchItemResult {
    const now = this.now();
    const reason = `已发出，结果未知（未收到确定回执，禁止自动重发，请独立查证）：${rawReason}`;
    const updated = cloneRecord(intentSavedItem);
    updated.status = 'unknown';
    updated.failureReason = reason;
    updated.updatedAt = now;

    const nextItems = new Map(this.items);
    nextItems.set(updated.itemId, updated);
    this.commitItemsMutation(nextItems);
    this.operationLog?.markIndeterminateLocked?.(txId, reason);

    return {
      item: cloneRecord(updated),
      txId,
      status: 'unknown',
      statusSummary: reason,
    };
  }

  private markDispatchFailed(
    intentSavedItem: DeliveryItemRecord,
    txId: string,
    rawReason: string,
  ): DispatchItemResult {
    const now = this.now();
    const updated = cloneRecord(intentSavedItem);
    updated.status = 'failed';
    updated.failureReason = rawReason;
    updated.updatedAt = now;

    const nextItems = new Map(this.items);
    nextItems.set(updated.itemId, updated);
    this.commitItemsMutation(nextItems);
    this.operationLog?.markFailed?.(txId, rawReason);

    return {
      item: cloneRecord(updated),
      txId,
      status: 'failed',
      statusSummary: `未生效失败（failed）：${rawReason}`,
    };
  }

  /**
   * Dispatches ONLY items in `batchId` currently in `'approved'` state.
   * Already-completed (`submitted`, `verified`, `unknown`), invalidated (`staged`),
   * unapproved (`previewed`), and `out_of_preview_scope` items are strictly skipped and NEVER resent!
   */
  async dispatchApprovedInBatch(
    batchId: string,
    options: Omit<DispatchItemOptions, 'actionId'> = {},
  ): Promise<DispatchBatchResult> {
    const dispatched: DispatchItemResult[] = [];
    const skipped: DispatchBatchResult['skipped'] = [];
    const errors: DispatchBatchResult['errors'] = [];

    for (const item of this.listItems({ batchId })) {
      if (item.status !== 'approved') {
        skipped.push({
          itemId: item.itemId,
          status: item.status,
          reason:
            IMMUTABLE_POST_DISPATCH_STATUSES.has(item.status)
              ? `已完成或已进入发送终态（${item.status}），不随批次重发`
              : `当前状态为 "${item.status}"，未处于已批准态`,
        });
        continue;
      }

      try {
        const res = await this.dispatchItem(item.itemId, options);
        dispatched.push(res);
      } catch (err) {
        errors.push({
          itemId: item.itemId,
          code: err instanceof DeliveryStagingError ? err.code : 'UNKNOWN_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { dispatched, skipped, errors };
  }

  // -------------------------------------------------------------------------
  // Independent End-to-End Verification (`submitted | unknown -> verified | failed`)
  // -------------------------------------------------------------------------

  /**
   * Independently verifies a dispatched (`submitted`, `unknown`, or interrupted `intent_saved`) item
   * from the receiving end (HTTP inbox + attachment SHA-256 readback, or ERP `GET /api/visits/:businessId`).
   * Strictly read-only — NEVER resends or writes!
   */
  async verifyDeliveryItem(itemId: string): Promise<VerificationResult> {
    const existing = this.requireItem(itemId);

    if (!isControlledExitChannel(existing.channel) || existing.status === 'out_of_preview_scope') {
      throw new DeliveryStagingError(
        'OUT_OF_PREVIEW_SCOPE',
        `Channel "${existing.channel}" is out of preview scope and cannot be verified`,
      );
    }

    if (existing.status === 'verified') {
      return {
        item: cloneRecord(existing),
        verified: true,
        status: 'verified',
        summary: existing.verificationEvidence || '已完成独立核对（verified）',
        mismatches: [],
      };
    }

    if (
      existing.status !== 'submitted' &&
      existing.status !== 'unknown' &&
      existing.status !== 'intent_saved'
    ) {
      throw new DeliveryStagingError(
        'INVALID_TRANSITION',
        `Cannot verify item "${itemId}" in state "${existing.status}"`,
      );
    }

    if (existing.channel === 'test_smtp_host_adapter' && existing.email) {
      return await this.verifyEmailItem(existing);
    }
    if (existing.channel === 'demo_erp_host_adapter' && existing.erp) {
      return await this.verifyErpItem(existing);
    }

    throw new DeliveryStagingError('INVALID_INPUT', `Unsupported controlled channel: ${existing.channel}`);
  }

  private async verifyEmailItem(existing: DeliveryItemRecord): Promise<VerificationResult> {
    if (!this.smtpVerifier) {
      throw new DeliveryStagingError(
        'VERIFIER_NOT_CONFIGURED',
        'Independent SMTP HTTP verification client is not configured',
      );
    }

    const email = existing.email!;
    const targetMsgIdNorm = normalizeMessageId(email.messageId);
    const recipientsToCheck = Array.from(
      new Set([
        ...email.envelopeTo,
        ...(email.cc ?? []),
        ...(email.bcc ?? []),
      ].map((r) => normalizeEmailAddress(r))),
    );

    // Read frozen attachment bytes once for byte-for-byte verification.
    const frozenCopies = email.attachments.map((att) => ({
      att,
      bytes: this.readAndVerifyFrozenAttachment(att),
    }));

    const mismatches: string[] = [];
    let foundInAnyInbox = false;
    const verifiedRecipients: string[] = [];
    const verifiedAttachmentHashes: string[] = [];

    try {
      for (const recipient of recipientsToCheck) {
        const inbox = await this.smtpVerifier.getInbox(recipient);
        const matching = inbox.filter((m) => normalizeMessageId(m.messageId) === targetMsgIdNorm);

        if (matching.length === 0) {
          mismatches.push(`收件箱 "${recipient}" 未找到 Message-ID=${email.messageId}`);
          continue;
        }
        foundInAnyInbox = true;

        if (matching.length > 1) {
          mismatches.push(
            `收件箱 "${recipient}" 发现重复邮件（count=${matching.length}）for Message-ID=${email.messageId}`,
          );
          continue;
        }

        const received = matching[0];
        if (!received) {
          mismatches.push(`收件箱 "${recipient}" 匹配邮件为空`);
          continue;
        }
        if (received.subject !== email.subject) {
          mismatches.push(
            `收件箱 "${recipient}" 标题不匹配（expected="${email.subject}", actual="${received.subject}"）`,
          );
        }
        if (received.bodyText.trim() !== email.bodyText.trim()) {
          mismatches.push(`收件箱 "${recipient}" 正文内容与冻结载荷不匹配`);
        }
        if (received.attachments.length !== frozenCopies.length) {
          mismatches.push(
            `收件箱 "${recipient}" 附件数量不匹配（expected=${frozenCopies.length}, actual=${received.attachments.length}）`,
          );
          continue;
        }

        for (let idx = 0; idx < frozenCopies.length; idx++) {
          const frozenCopy = frozenCopies[idx];
          const summary = received.attachments[idx];
          if (!frozenCopy || !summary) {
            mismatches.push(`收件箱 "${recipient}" 附件[${idx}] 缺失`);
            continue;
          }
          const { att, bytes: frozenBytes } = frozenCopy;
          if (summary.filename !== att.filename) {
            mismatches.push(
              `收件箱 "${recipient}" 附件[${idx}] 文件名不匹配（expected="${att.filename}", actual="${summary.filename}"）`,
            );
          }

          const downloaded = await this.smtpVerifier.getAttachment(received.messageId, summary.index);
          const downloadedSha = sha256Buffer(downloaded.content);

          if (downloaded.sha256 && downloaded.sha256 !== downloadedSha) {
            mismatches.push(
              `收件箱 "${recipient}" 附件 "${att.filename}" 服务端声明 SHA-256 与下载字节不一致`,
            );
          }
          if (
            downloaded.content.length !== frozenBytes.length ||
            downloadedSha !== att.sha256 ||
            Buffer.compare(downloaded.content, frozenBytes) !== 0
          ) {
            mismatches.push(
              `收件箱 "${recipient}" 附件 "${att.filename}" 解码后字节/SHA-256 与冻结副本不一致（expected=${att.sha256}, actual=${downloadedSha}）`,
            );
          } else {
            verifiedAttachmentHashes.push(`${att.filename}:${downloadedSha}`);
          }
        }

        verifiedRecipients.push(recipient);
      }
    } catch (err) {
      const msg = `独立读回收件箱失败（不重发，保持结果未知）：${err instanceof Error ? err.message : String(err)}`;
      return this.transitionAfterVerification(existing, 'unknown', msg, [msg]);
    }

    if (mismatches.length === 0) {
      const evidence = `独立核对通过：收件箱 [${verifiedRecipients.join(', ')}] 各收到恰好 1 封（Message-ID=${email.messageId}），解码后附件与冻结副本逐字节一致 [${verifiedAttachmentHashes.join(', ')}]`;
      return this.transitionAfterVerification(existing, 'verified', evidence, []);
    }

    // If item was unknown/interrupted and clean HTTP readback proved 0 deliveries across all inboxes -> failed (no effect proven).
    if (!foundInAnyInbox && (existing.status === 'unknown' || existing.status === 'intent_saved')) {
      const reason = `独立查证全部收件箱均未收到该邮件，确认未投递（failed）：${mismatches.join('；')}`;
      return this.transitionAfterVerification(existing, 'failed', reason, mismatches);
    }

    const reason = `独立核对发现不匹配（保持 unknown，禁止自动重发）：${mismatches.join('；')}`;
    return this.transitionAfterVerification(existing, 'unknown', reason, mismatches);
  }

  private async verifyErpItem(existing: DeliveryItemRecord): Promise<VerificationResult> {
    if (!this.erpVerifier) {
      throw new DeliveryStagingError(
        'VERIFIER_NOT_CONFIGURED',
        'Independent Demo ERP verification client is not configured',
      );
    }

    const erp = existing.erp!;
    let lookup: ErpVisitLookupRecord | null;
    try {
      lookup = await this.erpVerifier.getVisitByBusinessId(erp.businessId);
    } catch (err) {
      const msg = `独立查询 ERP 失败（不重发，保持结果未知）：${err instanceof Error ? err.message : String(err)}`;
      return this.transitionAfterVerification(existing, 'unknown', msg, [msg]);
    }

    if (!lookup) {
      if (existing.status === 'unknown' || existing.status === 'intent_saved') {
        const reason = `按业务 ID "${erp.businessId}" 独立查询 ERP 未找到记录，确认未入账（failed）`;
        return this.transitionAfterVerification(existing, 'failed', reason, [reason]);
      }
      const reason = `适配器曾回报接受，但按业务 ID "${erp.businessId}" 独立查询 ERP 未找到记录（转 unknown）`;
      return this.transitionAfterVerification(existing, 'unknown', reason, [reason]);
    }

    const mismatches: string[] = [];
    if (lookup.commitCount !== 1) {
      mismatches.push(
        `业务 ID "${erp.businessId}" 入账条数应为 1，实际为 ${lookup.commitCount}`,
      );
    }
    if (lookup.businessId !== erp.businessId) {
      mismatches.push(`businessId 不匹配（expected="${erp.businessId}", actual="${lookup.businessId}"）`);
    }
    if (lookup.companyId !== erp.companyId) {
      mismatches.push(`companyId 不匹配（expected="${erp.companyId}", actual="${lookup.companyId}"）`);
    }
    if (lookup.idempotencyKey && lookup.idempotencyKey !== erp.idempotencyKey) {
      mismatches.push(
        `idempotencyKey 不匹配（expected="${erp.idempotencyKey}", actual="${lookup.idempotencyKey}"）`,
      );
    }

    for (const [key, expectedVal] of Object.entries(erp.fieldsToWrite)) {
      const actualVal = lookup.fields[key];
      if (actualVal !== expectedVal) {
        mismatches.push(`字段 "${key}" 不匹配（expected="${expectedVal}", actual="${actualVal ?? '<missing>'}"）`);
      }
    }

    if (mismatches.length === 0) {
      const evidence = `ERP 独立查询核对通过：businessId=${erp.businessId}, companyId=${erp.companyId}, commitCount=1, 全部 ${Object.keys(erp.fieldsToWrite).length} 个字段完全一致`;
      return this.transitionAfterVerification(existing, 'verified', evidence, []);
    }

    const reason = `ERP 独立查询核对不匹配（保持 unknown，禁止自动重发）：${mismatches.join('；')}`;
    return this.transitionAfterVerification(existing, 'unknown', reason, mismatches);
  }

  private transitionAfterVerification(
    existing: DeliveryItemRecord,
    nextStatus: 'verified' | 'unknown' | 'failed',
    summary: string,
    mismatches: string[],
  ): VerificationResult {
    const now = this.now();
    const updated = cloneRecord(existing);
    updated.status = nextStatus;
    updated.updatedAt = now;

    if (nextStatus === 'verified') {
      updated.verifiedAt = now;
      updated.verificationEvidence = summary;
      updated.failureReason = undefined;
    } else if (nextStatus === 'failed') {
      updated.failureReason = summary;
    } else {
      updated.failureReason = summary;
    }

    const nextItems = new Map(this.items);
    nextItems.set(updated.itemId, updated);
    this.commitItemsMutation(nextItems);

    // Reconcile operation log cleanly without ever triggering resend.
    if (this.operationLog && updated.txId) {
      const targetRef = buildTargetRef(updated);
      try {
        if (nextStatus === 'verified') {
          if (this.operationLog.isTargetLocked(targetRef)) {
            this.operationLog.unlockTargetAfterHumanResolution?.(targetRef, summary);
          }
          this.operationLog.markViewBackfilled?.(updated.txId, 'delivery_manifest');
          this.operationLog.markReconciled?.(updated.txId, summary);
        } else if (nextStatus === 'failed') {
          if (this.operationLog.isTargetLocked(targetRef)) {
            this.operationLog.unlockTargetAfterHumanResolution?.(targetRef, summary);
          }
          this.operationLog.markFailed?.(updated.txId, summary);
        } else {
          this.operationLog.markIndeterminateLocked?.(updated.txId, summary);
        }
      } catch {
        // Non-fatal if operationLog already settled this txId in a prior verification pass.
      }
    }

    return {
      item: cloneRecord(updated),
      verified: nextStatus === 'verified',
      status: nextStatus,
      summary,
      mismatches,
    };
  }

  // -------------------------------------------------------------------------
  // Original Version Retention Expiry Control (For Reply-to-Original Tests)
  // -------------------------------------------------------------------------

  markOriginalVersionExpired(itemId: string): void {
    this.requireItem(itemId);
    const nextExpired = new Set(this.expiredOriginalItemIds);
    nextExpired.add(itemId);
    this.commitItemsMutation(new Map(this.items), { expiredOriginalItemIds: nextExpired });
  }

  // -------------------------------------------------------------------------
  // Reply-to-Original Mapper (`ingestIncomingReply`) — Codex §6.1 #5
  // -------------------------------------------------------------------------

  /**
   * Maps an incoming reply back to the exact ORIGINAL sent version using:
   * 1. `In-Reply-To` / `References` Message-ID match against sent email delivery items,
   * 2. Sender cross-check against original recipients,
   * 3. Intact (non-expired, non-missing) original sent version & frozen attachments,
   * 4. Original sent version's `pageToObjectMap` (`visitId + companyId`).
   *
   * NEVER guesses by page number, subject, or sender alone! Any missing reference,
   * forwarding, multiple candidates, expired/missing original version, or missing original
   * page map returns `resolutionStatus: 'ambiguous_needs_human_pick'` with `ambiguityReasons`.
   *
   * NEVER auto-commits to local workbook, NEVER triggers any send, NEVER triggers any ERP write.
   */
  ingestIncomingReply(reply: IncomingReplyInput): IncomingReplyCandidate {
    const replyMessageId = (reply.replyMessageId ?? reply.messageId ?? '').trim();
    if (!replyMessageId || !reply.from?.trim()) {
      throw new DeliveryStagingError('INVALID_INPUT', 'replyMessageId (or messageId) and from are required');
    }

    const now = reply.receivedAt ?? this.now();
    const candidateId = `reply_cand_${crypto.randomBytes(6).toString('hex')}`;
    const ambiguityReasons: string[] = [];

    // 1. Check forwarded messages (never auto-guess).
    if (isForwardedReply(reply)) {
      ambiguityReasons.push('forwarded_message: 检测到转发邮件，禁止自动推断原发出版与收件公司，请人工指认');
    }

    // 2. Gather normalized references from In-Reply-To & References.
    const refIds = new Set<string>();
    if (reply.inReplyTo) {
      const norm = normalizeMessageId(reply.inReplyTo);
      if (norm) refIds.add(norm);
    }
    if (Array.isArray(reply.references)) {
      for (const ref of reply.references) {
        const norm = normalizeMessageId(ref);
        if (norm) refIds.add(norm);
      }
    }

    if (refIds.size === 0) {
      ambiguityReasons.push(
        'missing_references: 缺少 In-Reply-To / References 原邮件引用，严禁仅按页码、标题或发件人猜测',
      );
    }

    // 3. Match sent email delivery items strictly by Message-ID reference.
    const matchedItems: DeliveryItemRecord[] = [];
    if (refIds.size > 0) {
      for (const item of this.items.values()) {
        if (item.channel !== 'test_smtp_host_adapter' || !item.email) continue;
        if (!SENT_STATUSES.has(item.status)) continue;
        const sentMsgNorm = normalizeMessageId(item.email.messageId);
        if (sentMsgNorm && refIds.has(sentMsgNorm)) {
          matchedItems.push(item);
        }
      }

      if (matchedItems.length === 0) {
        ambiguityReasons.push(
          'original_delivery_not_found: 未找到与引用 Message-ID 匹配的已发出邮件（原发出版可能已过期或缺失）',
        );
      } else if (matchedItems.length > 1) {
        ambiguityReasons.push(
          `multiple_original_candidates: 引用同时命中多封已发出邮件（${matchedItems.map((m) => m.itemId).join(', ')}），请人工指认`,
        );
      }
    }

    const matchedItem = matchedItems.length === 1 ? matchedItems[0] : undefined;

    // 4. Verify sender matches one of the original email's recipients.
    if (matchedItem && matchedItem.email) {
      const replySenderNorm = normalizeEmailAddress(reply.from);
      const originalRecipients = new Set(
        [
          ...matchedItem.email.envelopeTo,
          ...(matchedItem.email.cc ?? []),
          ...(matchedItem.email.bcc ?? []),
        ].map((addr) => normalizeEmailAddress(addr)),
      );
      if (!originalRecipients.has(replySenderNorm)) {
        ambiguityReasons.push(
          `sender_mismatch: 发件人 "${replySenderNorm}" 不在原邮件收件人列表中（可能是代回或转发），请人工指认`,
        );
      }

      // 5. Verify original sent version is neither expired nor missing its frozen attachments.
      const sentTime = matchedItem.submittedAt ?? matchedItem.createdAt;
      const isExpired =
        this.expiredOriginalItemIds.has(matchedItem.itemId) ||
        (this.originalVersionRetentionMs !== undefined &&
          now - sentTime > this.originalVersionRetentionMs);

      if (isExpired) {
        ambiguityReasons.push(
          `original_version_expired: 原发出版 "${matchedItem.itemId}" 已过期，不可用当前版替代，请人工指认`,
        );
      } else {
        for (const att of matchedItem.email.attachments) {
          try {
            this.readAndVerifyFrozenAttachment(att);
          } catch {
            ambiguityReasons.push(
              `original_attachment_missing: 原发出版冻结附件 "${att.filename}" 缺失或已失效，不可用当前版替代`,
            );
          }
        }
      }
    }

    // 6. Resolve company object (visitId + companyId) strictly from ORIGINAL sent version's pageToObjectMap.
    const requestedPage =
      reply.referencedPage !== undefined
        ? reply.referencedPage
        : parseReferencedPageFromText(reply.bodyText);

    let resolvedObject: SpreadsheetIdentityKey | undefined;
    let resolvedPage: number | undefined;

    if (matchedItem && matchedItem.email && ambiguityReasons.length === 0) {
      const mergedPageMap = new Map<string, SpreadsheetIdentityKey>();
      let pageMapConflict = false;

      for (const att of matchedItem.email.attachments) {
        if (!att.pageToObjectMap) continue;
        for (const [pageKey, obj] of Object.entries(att.pageToObjectMap)) {
          const existingObj = mergedPageMap.get(pageKey);
          if (
            existingObj &&
            (existingObj.visitId !== obj.visitId || existingObj.companyId !== obj.companyId)
          ) {
            pageMapConflict = true;
          } else {
            mergedPageMap.set(pageKey, { visitId: obj.visitId, companyId: obj.companyId });
          }
        }
      }

      if (pageMapConflict) {
        ambiguityReasons.push('conflicting_original_page_map: 原发出版附件间存在冲突的页码对象映射，请人工指认');
      } else if (requestedPage !== undefined) {
        const mapped = mergedPageMap.get(String(requestedPage));
        if (!mapped) {
          ambiguityReasons.push(
            `original_page_mapping_missing: 原发出版中缺少第 ${requestedPage} 页到公司对象的映射，严禁按重排后的当前页码猜测`,
          );
        } else {
          resolvedObject = mapped;
          resolvedPage = requestedPage;
        }
      } else {
        // No page explicitly mentioned in reply: safe ONLY if original version maps unambiguously to 1 object.
        const uniqueObjs = new Map<string, { obj: SpreadsheetIdentityKey; page?: number }>();
        for (const [pageKey, obj] of mergedPageMap.entries()) {
          const key = `${obj.visitId}::${obj.companyId}`;
          const parsedPage = Number.parseInt(pageKey, 10);
          if (!uniqueObjs.has(key)) {
            uniqueObjs.set(key, {
              obj,
              page: Number.isSafeInteger(parsedPage) ? parsedPage : undefined,
            });
          }
        }

        if (uniqueObjs.size === 1) {
          const single = Array.from(uniqueObjs.values())[0];
          if (single) {
            resolvedObject = single.obj;
            resolvedPage = single.page;
          }
        } else if (uniqueObjs.size > 1) {
          ambiguityReasons.push(
            'ambiguous_multi_object_original: 原发出版包含多个公司/拜访对象且回信未指明页码，请人工指认',
          );
        } else {
          // Single-company email without multi-page map -> anchored directly to the delivery item's visitId + companyId.
          resolvedObject = {
            visitId: matchedItem.visitId,
            companyId: matchedItem.companyId,
          };
        }
      }
    }

    // 7. Build candidate (strictly humanApproved: false, autoTriggersSend: false, autoTriggersErpWrite: false).
    let candidate: IncomingReplyCandidate;

    if (ambiguityReasons.length > 0 || !matchedItem || !resolvedObject) {
      candidate = {
        version: 1,
        candidateId,
        replyMessageId,
        ...(reply.inReplyTo ? { inReplyTo: reply.inReplyTo.trim() } : {}),
        ...(reply.references && reply.references.length > 0
          ? { references: reply.references.map((r) => r.trim()).filter(Boolean) }
          : {}),
        from: reply.from.trim(),
        subject: reply.subject,
        bodyText: reply.bodyText,
        resolutionStatus: 'ambiguous_needs_human_pick',
        ambiguityReasons:
          ambiguityReasons.length > 0
            ? ambiguityReasons
            : ['ambiguous_resolution: 无法唯一确定原发出版对应对象，请人工指认'],
        humanApproved: false,
        autoTriggersSend: false,
        autoTriggersErpWrite: false,
        createdAt: now,
      };
    } else {
      const proposedPatch = extractReplyProposedPatch(reply.bodyText);
      const summaryParts: string[] = [
        `匹配原发出邮件 ${matchedItem.itemId}（Message-ID=${matchedItem.email!.messageId}）`,
        resolvedPage !== undefined
          ? `当时第 ${resolvedPage} 页 -> visitId=${resolvedObject.visitId}, companyId=${resolvedObject.companyId}`
          : `原发对象 -> visitId=${resolvedObject.visitId}, companyId=${resolvedObject.companyId}`,
      ];

      if (resolvedPage !== undefined && reply.currentPageToObjectMap) {
        const currentAtSamePage = reply.currentPageToObjectMap[String(resolvedPage)];
        if (
          currentAtSamePage &&
          (currentAtSamePage.companyId !== resolvedObject.companyId ||
            currentAtSamePage.visitId !== resolvedObject.visitId)
        ) {
          summaryParts.push(
            `注意：当前稿第 ${resolvedPage} 页已重排为 ${currentAtSamePage.visitId}/${currentAtSamePage.companyId}，已严格锁定原发出版对象 ${resolvedObject.visitId}/${resolvedObject.companyId}，不误改当前第 ${resolvedPage} 页`,
          );
        }
      }

      candidate = {
        version: 1,
        candidateId,
        replyMessageId,
        ...(reply.inReplyTo ? { inReplyTo: reply.inReplyTo.trim() } : {}),
        ...(reply.references && reply.references.length > 0
          ? { references: reply.references.map((r) => r.trim()).filter(Boolean) }
          : {}),
        from: reply.from.trim(),
        subject: reply.subject,
        bodyText: reply.bodyText,
        resolutionStatus: 'mapped_to_original',
        matchedDeliveryItemId: matchedItem.itemId,
        matchedVisitId: resolvedObject.visitId,
        matchedCompanyId: resolvedObject.companyId,
        ...(resolvedPage !== undefined ? { matchedOriginalPage: resolvedPage } : {}),
        originalSentSummary: summaryParts.join('；'),
        proposedPatch,
        humanApproved: false,
        autoTriggersSend: false,
        autoTriggersErpWrite: false,
        createdAt: now,
      };
    }

    const nextCandidates = new Map(this.replyCandidates);
    nextCandidates.set(candidateId, candidate);
    this.commitCandidatesMutation(nextCandidates);
    return cloneRecord(candidate);
  }

  /**
   * Allows a human to explicitly disambiguate an `ambiguous_needs_human_pick` reply candidate.
   * Still remains unapproved (`humanApproved: false`) until explicitly approved, and NEVER triggers send/ERP.
   */
  resolveAmbiguousReplyCandidate(
    candidateId: string,
    pick: {
      deliveryItemId: string;
      visitId: string;
      companyId: string;
      originalPage?: number;
      note?: string;
    },
  ): IncomingReplyCandidate {
    const existing = this.replyCandidates.get(candidateId);
    if (!existing) {
      throw new DeliveryStagingError('CANDIDATE_NOT_FOUND', `Reply candidate not found: ${candidateId}`);
    }
    const deliveryItem = this.requireItem(pick.deliveryItemId);

    const updated = cloneRecord(existing);
    updated.resolutionStatus = 'mapped_to_original';
    updated.matchedDeliveryItemId = deliveryItem.itemId;
    updated.matchedVisitId = pick.visitId;
    updated.matchedCompanyId = pick.companyId;
    updated.matchedOriginalPage = pick.originalPage;
    updated.originalSentSummary = `经人工指认关联原发出项 ${deliveryItem.itemId} -> visitId=${pick.visitId}, companyId=${pick.companyId}`;
    updated.proposedPatch = pick.note
      ? { ...extractReplyProposedPatch(existing.bodyText), note: pick.note }
      : extractReplyProposedPatch(existing.bodyText);
    updated.ambiguityReasons = undefined;
    updated.humanApproved = false;
    updated.autoTriggersSend = false;
    updated.autoTriggersErpWrite = false;

    const nextCandidates = new Map(this.replyCandidates);
    nextCandidates.set(candidateId, updated);
    this.commitCandidatesMutation(nextCandidates);
    return cloneRecord(updated);
  }

  /**
   * Records explicit human approval of a resolved reply candidate for local handback.
   * Strictly NEVER triggers email dispatch or ERP write (`autoTriggersSend: false, autoTriggersErpWrite: false`).
   */
  approveReplyCandidate(candidateId: string): IncomingReplyCandidate {
    const existing = this.replyCandidates.get(candidateId);
    if (!existing) {
      throw new DeliveryStagingError('CANDIDATE_NOT_FOUND', `Reply candidate not found: ${candidateId}`);
    }
    if (existing.resolutionStatus !== 'mapped_to_original') {
      throw new DeliveryStagingError(
        'INVALID_TRANSITION',
        `Cannot approve ambiguous reply candidate "${candidateId}" before human disambiguation`,
      );
    }

    const updated = cloneRecord(existing);
    updated.humanApproved = true;
    updated.autoTriggersSend = false;
    updated.autoTriggersErpWrite = false;

    const nextCandidates = new Map(this.replyCandidates);
    nextCandidates.set(candidateId, updated);
    this.commitCandidatesMutation(nextCandidates);
    return cloneRecord(updated);
  }

  // -------------------------------------------------------------------------
  // Internal Lookup Helper
  // -------------------------------------------------------------------------

  private requireItem(itemId: string): DeliveryItemRecord {
    const found = this.items.get(itemId);
    if (!found) {
      throw new DeliveryStagingError('ITEM_NOT_FOUND', `Delivery item not found: ${itemId}`);
    }
    return found;
  }
}
