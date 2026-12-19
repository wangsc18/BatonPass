import crypto from 'node:crypto';
import type {
  ActAction,
  ActResult,
  ApprovalDecisionInput,
  ApprovalResolveResult,
  ApprovalStatus,
  ApprovalTarget,
  ApprovalTerminalReason,
  ApprovalTransaction,
  BusinessFields,
  DeliveryOutcome,
} from '@batonpass/protocol';

export interface HoldReleaseOutcome {
  allow: boolean;
  status: ApprovalStatus;
  reason: ApprovalTerminalReason;
}

export interface CreateHoldInput {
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
  timeoutMs?: number;
}

export interface CreatedHold {
  transaction: ApprovalTransaction;
  /** Secret nonce handed ONLY to the trusted Commit Card UI (never returned via MCP outbox). */
  trustedUiNonce: string;
}

export interface ApprovalManagerHooks {
  onTransactionCreated?: (tx: ApprovalTransaction, trustedUiNonce: string) => void;
  onTransactionResolved?: (tx: ApprovalTransaction) => void;
}

interface ActiveHold {
  tx: ApprovalTransaction;
  trustedUiNonce: string;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  release: (outcome: HoldReleaseOutcome) => void;
}

const DEFAULT_HOLD_TIMEOUT_MS = 30_000;
const MAX_HISTORY_SIZE = 500;

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalizeJson(item)).join(',') + ']';
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    '{' +
    keys
      .map((k) => `${JSON.stringify(k)}:${canonicalizeJson((value as Record<string, unknown>)[k])}`)
      .join(',') +
    '}'
  );
}

export function exactBusinessFieldsEqual(a: BusinessFields, b: BusinessFields): boolean {
  return canonicalizeJson(a) === canonicalizeJson(b);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function cloneFields(fields: BusinessFields): BusinessFields {
  const out: BusinessFields = {};
  for (const k of Object.keys(fields).sort()) {
    out[k] = fields[k] ?? null;
  }
  return out;
}

/**
 * Single-completion approval transaction lock (Codex PHASE_1_REVIEW Q2 & Q3 #6-7).
 * - Exactly ONE of approve / reject / timeout / takeover / close / navigation / revoke wins.
 * - Release callback is guaranteed to execute at most once; timers are always cleared.
 * - Strictly verifies exact businessFields + policyVersion + trustedUiNonce (no SimHash).
 */
export class ApprovalManager {
  private readonly active = new Map<string, ActiveHold>();
  private readonly history = new Map<string, ApprovalTransaction>();
  private readonly hooks: ApprovalManagerHooks;

  constructor(hooks: ApprovalManagerHooks = {}) {
    this.hooks = hooks;
  }

  hold(
    input: CreateHoldInput,
    release: (outcome: HoldReleaseOutcome) => void,
  ): CreatedHold {
    const now = Date.now();
    const timeoutMs = Math.max(20, input.timeoutMs ?? DEFAULT_HOLD_TIMEOUT_MS);
    const txId = `tx_${crypto.randomUUID()}`;
    const trustedUiNonce = crypto.randomBytes(24).toString('hex');

    const tx: ApprovalTransaction = {
      txId,
      principalId: input.principalId,
      seatId: input.seatId,
      seatInstanceId: input.seatInstanceId,
      epoch: input.epoch,
      docGen: input.docGen,
      policyVersion: input.policyVersion,
      target: { ...input.target },
      businessFields: cloneFields(input.businessFields),
      summaryText: input.summaryText,
      idempotencyKey: input.idempotencyKey,
      createdAt: now,
      expiresAt: now + timeoutMs,
      status: 'held',
    };

    const timer = setTimeout(() => {
      this.settle(txId, 'timeout', 'timeout', false);
    }, timeoutMs);
    timer.unref?.();

    const entry: ActiveHold = {
      tx,
      trustedUiNonce,
      settled: false,
      timer,
      release,
    };

    this.active.set(txId, entry);
    this.recordHistory(tx);
    this.hooks.onTransactionCreated?.(this.snapshotTx(tx), trustedUiNonce);

    return { transaction: this.snapshotTx(tx), trustedUiNonce };
  }

  /**
   * Resolves a held transaction from the trusted Commit Card UI.
   * Atomically verifies nonce, expiry, policyVersion, and exact businessFields before releasing.
   */
  resolveDecision(input: ApprovalDecisionInput): ApprovalResolveResult {
    const entry = this.active.get(input.txId);
    if (!entry) {
      const past = this.history.get(input.txId);
      if (past) {
        return {
          ok: false,
          code: 'ALREADY_RESOLVED',
          message: `Transaction "${input.txId}" already resolved with status "${past.status}"`,
          transaction: this.snapshotTx(past),
        };
      }
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `Transaction "${input.txId}" not found`,
      };
    }

    if (entry.settled) {
      return {
        ok: false,
        code: 'ALREADY_RESOLVED',
        message: `Transaction "${input.txId}" already settled`,
        transaction: this.snapshotTx(entry.tx),
      };
    }

    if (!timingSafeStringEqual(input.trustedUiNonce, entry.trustedUiNonce)) {
      return {
        ok: false,
        code: 'INVALID_NONCE',
        message: 'Invalid trusted UI nonce',
      };
    }

    if (Date.now() > entry.tx.expiresAt) {
      this.settle(input.txId, 'timeout', 'timeout', false);
      return {
        ok: false,
        code: 'EXPIRED',
        message: 'Transaction expired before confirmation',
        transaction: this.snapshotTx(entry.tx),
      };
    }

    if (input.expectedPolicyVersion !== entry.tx.policyVersion) {
      return {
        ok: false,
        code: 'POLICY_MISMATCH',
        message: `Policy version mismatch: expected ${entry.tx.policyVersion}, got ${input.expectedPolicyVersion}`,
      };
    }

    if (input.expectedTarget) {
      const t = entry.tx.target;
      const e = input.expectedTarget;
      if (
        e.origin !== t.origin ||
        e.method.toUpperCase() !== t.method.toUpperCase() ||
        e.pathname !== t.pathname
      ) {
        return {
          ok: false,
          code: 'TARGET_MISMATCH',
          message: `Target mismatch: expected ${t.method} ${t.origin}${t.pathname}`,
        };
      }
    }

    if (
      (input.expectedSeatInstanceId !== undefined &&
        input.expectedSeatInstanceId !== entry.tx.seatInstanceId) ||
      (input.expectedEpoch !== undefined && input.expectedEpoch !== entry.tx.epoch) ||
      (input.expectedDocGen !== undefined && input.expectedDocGen !== entry.tx.docGen)
    ) {
      return {
        ok: false,
        code: 'CONTEXT_MISMATCH',
        message: 'Seat instance, epoch, or docGen does not match held transaction',
      };
    }

    if (input.decision === 'approve') {
      if (!exactBusinessFieldsEqual(input.expectedBusinessFields, entry.tx.businessFields)) {
        return {
          ok: false,
          code: 'FIELDS_MISMATCH',
          message: 'Exact business fields do not match held transaction; approval rejected',
        };
      }
      this.settle(input.txId, 'approved', 'human_approved', true);
    } else {
      this.settle(input.txId, 'rejected', 'human_rejected', false);
    }

    return { ok: true, transaction: this.snapshotTx(entry.tx) };
  }

  cancel(txId: string, reason: ApprovalTerminalReason): boolean {
    return this.settle(txId, 'cancelled', reason, false);
  }

  cancelForSeat(seatId: string, reason: ApprovalTerminalReason): number {
    let cancelled = 0;
    for (const [txId, entry] of [...this.active.entries()]) {
      if (entry.tx.seatId === seatId && !entry.settled) {
        if (this.settle(txId, 'cancelled', reason, false)) {
          cancelled += 1;
        }
      }
    }
    return cancelled;
  }

  cancelAll(reason: ApprovalTerminalReason): number {
    let cancelled = 0;
    for (const txId of [...this.active.keys()]) {
      if (this.settle(txId, 'cancelled', reason, false)) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /**
   * Records delivery outcome after an approved request was released.
   * When outcome is 'unknown', transitions status to 'unknown' to prevent blind retries.
   */
  markDeliveryOutcome(txId: string, outcome: DeliveryOutcome): ApprovalTransaction | null {
    const tx = this.history.get(txId);
    if (!tx) return null;
    tx.deliveryOutcome = outcome;
    if (outcome === 'unknown' && tx.status === 'approved') {
      tx.status = 'unknown';
    }
    return this.snapshotTx(tx);
  }

  getTransaction(txId: string, principalId?: string): ApprovalTransaction | null {
    const tx = this.history.get(txId);
    if (!tx) return null;
    if (principalId && tx.principalId !== principalId) return null;
    return this.snapshotTx(tx);
  }

  listTransactions(opts?: { principalId?: string; seatId?: string }): ApprovalTransaction[] {
    const out: ApprovalTransaction[] = [];
    for (const tx of this.history.values()) {
      if (opts?.principalId && tx.principalId !== opts.principalId) continue;
      if (opts?.seatId && tx.seatId !== opts.seatId) continue;
      out.push(this.snapshotTx(tx));
    }
    return out;
  }

  getActiveHoldCount(seatId?: string): number {
    let n = 0;
    for (const entry of this.active.values()) {
      if (entry.settled) continue;
      if (seatId && entry.tx.seatId !== seatId) continue;
      n += 1;
    }
    return n;
  }

  private settle(
    txId: string,
    status: ApprovalStatus,
    reason: ApprovalTerminalReason,
    allow: boolean,
  ): boolean {
    const entry = this.active.get(txId);
    if (!entry || entry.settled) return false;

    entry.settled = true;
    clearTimeout(entry.timer);
    this.active.delete(txId);

    entry.tx.status = status;
    entry.tx.terminalReason = reason;
    entry.tx.resolvedAt = Date.now();

    try {
      entry.release({ allow, status, reason });
    } catch {
      // Never allow callback exceptions to leave dangling state
    }

    this.hooks.onTransactionResolved?.(this.snapshotTx(entry.tx));
    return true;
  }

  private recordHistory(tx: ApprovalTransaction): void {
    this.history.set(tx.txId, tx);
    if (this.history.size > MAX_HISTORY_SIZE) {
      for (const [oldId, oldTx] of this.history.entries()) {
        if (oldTx.status !== 'held') {
          this.history.delete(oldId);
          if (this.history.size <= MAX_HISTORY_SIZE) break;
        }
      }
    }
  }

  private snapshotTx(tx: ApprovalTransaction): ApprovalTransaction {
    return {
      ...tx,
      target: { ...tx.target },
      businessFields: cloneFields(tx.businessFields),
    };
  }
}

interface IdempotencyEntry {
  status: 'in_flight' | 'completed';
  payloadHash: string;
  result?: ActResult;
  createdAt: number;
}

/**
 * Per-(principal, seat, idempotencyKey) action deduplication store (Codex Q3 #7).
 * - `reserveInFlight` atomically reserves a key before executing async work so two
 *   concurrent calls with the same key cannot both pass `check()`.
 * - Same key + same canonical payload (completed) => returns cached ActResult (`replayedFromCache: true`).
 * - Same key + same canonical payload (in_flight) => returns `{ kind: 'in_flight' }`.
 * - Same key + different payload => rejects with `{ kind: 'conflict' }`.
 * - Never rewound by time-travel checkpoints.
 */
export class ActionIdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();

  private makeKey(principalId: string, seatId: string, idempotencyKey: string): string {
    return `${principalId}\0${seatId}\0${idempotencyKey}`;
  }

  private hashAction(action: ActAction): string {
    return crypto.createHash('sha256').update(canonicalizeJson(action)).digest('hex');
  }

  check(
    principalId: string,
    seatId: string,
    idempotencyKey: string,
    action: ActAction,
  ):
    | { kind: 'new'; payloadHash: string }
    | { kind: 'replay'; result: ActResult }
    | { kind: 'conflict'; message: string } {
    const res = this.inspect(principalId, seatId, idempotencyKey, action);
    if (res.kind === 'in_flight') {
      return { kind: 'conflict', message: res.message };
    }
    return res;
  }

  private inspect(
    principalId: string,
    seatId: string,
    idempotencyKey: string,
    action: ActAction,
  ):
    | { kind: 'new'; payloadHash: string }
    | { kind: 'in_flight'; message: string }
    | { kind: 'replay'; result: ActResult }
    | { kind: 'conflict'; message: string } {
    const key = this.makeKey(principalId, seatId, idempotencyKey);
    const payloadHash = this.hashAction(action);
    const existing = this.entries.get(key);
    if (!existing) {
      return { kind: 'new', payloadHash };
    }
    if (existing.payloadHash !== payloadHash) {
      return {
        kind: 'conflict',
        message: `Idempotency key "${idempotencyKey}" already used with a different action payload`,
      };
    }
    if (existing.status === 'in_flight') {
      return {
        kind: 'in_flight',
        message: `Action with idempotency key "${idempotencyKey}" is currently in flight`,
      };
    }
    return {
      kind: 'replay',
      result: { ...existing.result!, replayedFromCache: true },
    };
  }

  /**
   * Atomically reserves `(principalId, seatId, idempotencyKey)` before starting async execution.
   */
  reserveInFlight(
    principalId: string,
    seatId: string,
    idempotencyKey: string,
    action: ActAction,
  ):
    | { kind: 'reserved'; payloadHash: string }
    | { kind: 'in_flight'; message: string }
    | { kind: 'replay'; result: ActResult }
    | { kind: 'conflict'; message: string } {
    const status = this.inspect(principalId, seatId, idempotencyKey, action);
    if (status.kind !== 'new') return status;
    const key = this.makeKey(principalId, seatId, idempotencyKey);
    this.entries.set(key, {
      status: 'in_flight',
      payloadHash: status.payloadHash,
      createdAt: Date.now(),
    });
    return { kind: 'reserved', payloadHash: status.payloadHash };
  }

  record(
    principalId: string,
    seatId: string,
    idempotencyKey: string,
    payloadHash: string,
    result: ActResult,
  ): void {
    const key = this.makeKey(principalId, seatId, idempotencyKey);
    this.entries.set(key, {
      status: 'completed',
      payloadHash,
      result: { ...result },
      createdAt: Date.now(),
    });
  }

  /**
   * Releases an in-flight reservation ONLY if it has not been completed (e.g. rejected before side-effect).
   */
  abortInFlight(
    principalId: string,
    seatId: string,
    idempotencyKey: string,
    payloadHash: string,
  ): boolean {
    const key = this.makeKey(principalId, seatId, idempotencyKey);
    const existing = this.entries.get(key);
    if (!existing || existing.status !== 'in_flight' || existing.payloadHash !== payloadHash) {
      return false;
    }
    this.entries.delete(key);
    return true;
  }
}
