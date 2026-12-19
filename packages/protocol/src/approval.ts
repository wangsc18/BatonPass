/**
 * Outbound approval transaction contracts.
 * Strictly binds each approval to one transaction, exact business fields,
 * seat instance, epoch, docGen, and policy version. SimHash approvals are forbidden.
 */

export type ApprovalStatus =
  | 'held'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'timeout'
  | 'unknown';

export type ApprovalTerminalReason =
  | 'human_approved'
  | 'human_rejected'
  | 'timeout'
  | 'human_takeover'
  | 'seat_closed'
  | 'navigation'
  | 'policy_revoked'
  | 'taint_escalated'
  | 'internal_error';

export type DeliveryOutcome = 'delivered' | 'failed' | 'unknown';

export type BusinessFieldValue = string | number | boolean | null;

/** Exact normalized business fields displayed in trusted Commit Card and verified at release. */
export type BusinessFields = Record<string, BusinessFieldValue>;

export interface ApprovalTarget {
  origin: string;
  method: string;
  pathname: string;
  url: string;
  siteId?: string;
  operationId?: string;
}

export interface ApprovalTransaction {
  txId: string;
  principalId: string;
  seatId: string;
  seatInstanceId: string;
  epoch: number;
  docGen: number;
  policyVersion: string;
  target: ApprovalTarget;
  businessFields: BusinessFields;
  summaryText: string;
  idempotencyKey?: string;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  terminalReason?: ApprovalTerminalReason;
  resolvedAt?: number;
  deliveryOutcome?: DeliveryOutcome;
}

/**
 * Payload sent from the trusted Commit Card UI (batonpass://) to main process.
 * Verified atomically against the held transaction before releasing the request.
 */
export interface ApprovalDecisionInput {
  txId: string;
  decision: 'approve' | 'reject';
  /** Must match the exact businessFields displayed to the human at confirmation time. */
  expectedBusinessFields: BusinessFields;
  expectedPolicyVersion: string;
  /** Per-transaction nonce issued only to the trusted Commit Card renderer. */
  trustedUiNonce: string;
  /** Optional strict bindings verified when supplied (Codex Q3 #6). */
  expectedTarget?: Pick<ApprovalTarget, 'origin' | 'method' | 'pathname'>;
  expectedSeatInstanceId?: string;
  expectedEpoch?: number;
  expectedDocGen?: number;
}

export interface ApprovalResolveResult {
  ok: boolean;
  code?:
    | 'NOT_FOUND'
    | 'ALREADY_RESOLVED'
    | 'INVALID_NONCE'
    | 'POLICY_MISMATCH'
    | 'FIELDS_MISMATCH'
    | 'TARGET_MISMATCH'
    | 'CONTEXT_MISMATCH'
    | 'EXPIRED';
  message?: string;
  transaction?: ApprovalTransaction;
}
