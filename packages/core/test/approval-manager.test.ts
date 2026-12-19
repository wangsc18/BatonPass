import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ActionIdempotencyStore,
  ApprovalManager,
  type HoldReleaseOutcome,
} from '../src/approval-manager.js';

const BASE_HOLD = {
  principalId: 'agent-1',
  seatId: 'seat-1',
  seatInstanceId: 'inst-1',
  epoch: 3,
  docGen: 1,
  policyVersion: 'quote-demo-v1',
  target: {
    origin: 'http://127.0.0.1:4100',
    method: 'POST',
    pathname: '/quote/submit',
    url: 'http://127.0.0.1:4100/quote/submit',
    siteId: 'controlled-quote-demo',
    operationId: 'quote.submit',
  },
  businessFields: { customer: 'Acme', item: 'Widget', amount: 8800, note: 'ok' },
  summaryText: 'Submit Quote: amount=8800, customer=Acme, item=Widget, note=ok',
};

describe('ApprovalManager (single-completion transaction lock & exact business fields)', () => {
  it('verifies nonce, policyVersion, and exact businessFields before releasing once', () => {
    const mgr = new ApprovalManager();
    const releases: HoldReleaseOutcome[] = [];

    const { transaction, trustedUiNonce } = mgr.hold(BASE_HOLD, (o) => releases.push(o));
    assert.equal(transaction.status, 'held');
    assert.equal(mgr.getActiveHoldCount('seat-1'), 1);

    // Wrong nonce rejected, stays held
    assert.equal(
      mgr.resolveDecision({
        txId: transaction.txId,
        decision: 'approve',
        expectedBusinessFields: BASE_HOLD.businessFields,
        expectedPolicyVersion: 'quote-demo-v1',
        trustedUiNonce: 'bad-nonce',
      }).code,
      'INVALID_NONCE',
    );
    assert.equal(releases.length, 0);

    // Wrong policyVersion rejected
    assert.equal(
      mgr.resolveDecision({
        txId: transaction.txId,
        decision: 'approve',
        expectedBusinessFields: BASE_HOLD.businessFields,
        expectedPolicyVersion: 'other-policy-v2',
        trustedUiNonce,
      }).code,
      'POLICY_MISMATCH',
    );
    assert.equal(releases.length, 0);

    // Exact field mismatch (amount changed 8800 -> 10000) rejected (NO SimHash!)
    assert.equal(
      mgr.resolveDecision({
        txId: transaction.txId,
        decision: 'approve',
        expectedBusinessFields: { ...BASE_HOLD.businessFields, amount: 10000 },
        expectedPolicyVersion: 'quote-demo-v1',
        trustedUiNonce,
      }).code,
      'FIELDS_MISMATCH',
    );
    assert.equal(releases.length, 0);

    // Exact match (different key insertion order still canonical-equal) approves & releases ONCE
    const ok = mgr.resolveDecision({
      txId: transaction.txId,
      decision: 'approve',
      expectedBusinessFields: { note: 'ok', amount: 8800, item: 'Widget', customer: 'Acme' },
      expectedPolicyVersion: 'quote-demo-v1',
      trustedUiNonce,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.transaction?.status, 'approved');
    assert.equal(releases.length, 1);
    assert.equal(releases[0]?.allow, true);
    assert.equal(mgr.getActiveHoldCount('seat-1'), 0);

    // Late reject / late takeover cancel cannot fire callback a second time
    assert.equal(
      mgr.resolveDecision({
        txId: transaction.txId,
        decision: 'reject',
        expectedBusinessFields: BASE_HOLD.businessFields,
        expectedPolicyVersion: 'quote-demo-v1',
        trustedUiNonce,
      }).code,
      'ALREADY_RESOLVED',
    );
    assert.equal(mgr.cancelForSeat('seat-1', 'human_takeover'), 0);
    assert.equal(releases.length, 1);
  });

  it('cancels held transaction on human takeover and rejects late approval', () => {
    const mgr = new ApprovalManager();
    const releases: HoldReleaseOutcome[] = [];

    const { transaction, trustedUiNonce } = mgr.hold(BASE_HOLD, (o) => releases.push(o));
    const cancelledCount = mgr.cancelForSeat('seat-1', 'human_takeover');
    assert.equal(cancelledCount, 1);
    assert.equal(releases.length, 1);
    assert.deepEqual(releases[0], {
      allow: false,
      status: 'cancelled',
      reason: 'human_takeover',
    });

    // Late human approve after takeover loses cleanly
    const late = mgr.resolveDecision({
      txId: transaction.txId,
      decision: 'approve',
      expectedBusinessFields: BASE_HOLD.businessFields,
      expectedPolicyVersion: 'quote-demo-v1',
      trustedUiNonce,
    });
    assert.equal(late.ok, false);
    assert.equal(late.code, 'ALREADY_RESOLVED');
    assert.equal(releases.length, 1);
  });

  it('times out held transaction once and marks unknown delivery outcome safely', async () => {
    const mgr = new ApprovalManager();
    const releases: HoldReleaseOutcome[] = [];
    const { transaction } = mgr.hold({ ...BASE_HOLD, timeoutMs: 40 }, (o) => releases.push(o));

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(releases.length, 1);
    assert.equal(releases[0]?.status, 'timeout');
    assert.equal(mgr.getTransaction(transaction.txId)?.status, 'timeout');

    // Separate approved transaction marked unknown delivery
    const { transaction: tx2, trustedUiNonce: n2 } = mgr.hold(BASE_HOLD, () => {});
    mgr.resolveDecision({
      txId: tx2.txId,
      decision: 'approve',
      expectedBusinessFields: BASE_HOLD.businessFields,
      expectedPolicyVersion: 'quote-demo-v1',
      trustedUiNonce: n2,
    });
    const unk = mgr.markDeliveryOutcome(tx2.txId, 'unknown');
    assert.equal(unk?.status, 'unknown');
    assert.equal(unk?.deliveryOutcome, 'unknown');
  });

  it('enforces ActionIdempotencyStore replay vs conflict on differing payload', () => {
    const store = new ActionIdempotencyStore();
    const actionA = { kind: 'fill_field' as const, selector: '#amount', value: '8800' };
    const actionB = { kind: 'fill_field' as const, selector: '#amount', value: '9999' };

    const c1 = store.check('agent-1', 'seat-1', 'k1', actionA);
    assert.equal(c1.kind, 'new');
    store.record('agent-1', 'seat-1', 'k1', c1.payloadHash, {
      ok: true,
      seatId: 'seat-1',
      epoch: 3,
      docGen: 1,
      idempotencyKey: 'k1',
    });

    // Same key + same payload replays cached result
    const c2 = store.check('agent-1', 'seat-1', 'k1', actionA);
    assert.equal(c2.kind, 'replay');
    assert.equal(c2.result.replayedFromCache, true);

    // Same key + different payload rejects with conflict
    const c3 = store.check('agent-1', 'seat-1', 'k1', actionB);
    assert.equal(c3.kind, 'conflict');
  });

  it('verifies optional expectedTarget/context bindings and prevents concurrent double-dispatch via reserveInFlight', () => {
    const mgr = new ApprovalManager();
    const { transaction, trustedUiNonce } = mgr.hold(BASE_HOLD, () => {});

    // Target mismatch rejected
    assert.equal(
      mgr.resolveDecision({
        txId: transaction.txId,
        decision: 'approve',
        expectedBusinessFields: BASE_HOLD.businessFields,
        expectedPolicyVersion: 'quote-demo-v1',
        trustedUiNonce,
        expectedTarget: { origin: 'http://evil.test', method: 'POST', pathname: '/quote/submit' },
      }).code,
      'TARGET_MISMATCH',
    );

    // Context (epoch/docGen/instance) mismatch rejected
    assert.equal(
      mgr.resolveDecision({
        txId: transaction.txId,
        decision: 'approve',
        expectedBusinessFields: BASE_HOLD.businessFields,
        expectedPolicyVersion: 'quote-demo-v1',
        trustedUiNonce,
        expectedEpoch: 999,
      }).code,
      'CONTEXT_MISMATCH',
    );

    // Matching target + context succeeds
    assert.equal(
      mgr.resolveDecision({
        txId: transaction.txId,
        decision: 'approve',
        expectedBusinessFields: BASE_HOLD.businessFields,
        expectedPolicyVersion: 'quote-demo-v1',
        trustedUiNonce,
        expectedTarget: { origin: 'http://127.0.0.1:4100', method: 'POST', pathname: '/quote/submit' },
        expectedSeatInstanceId: 'inst-1',
        expectedEpoch: 3,
        expectedDocGen: 1,
      }).ok,
      true,
    );

    // Concurrent idempotency reservation prevents two in-flight actions with same key
    const store = new ActionIdempotencyStore();
    const act = { kind: 'click_selector' as const, selector: '#submit' };
    const r1 = store.reserveInFlight('agent-1', 'seat-1', 'sub-1', act);
    assert.equal(r1.kind, 'reserved');
    assert.equal(store.reserveInFlight('agent-1', 'seat-1', 'sub-1', act).kind, 'in_flight');
    assert.equal(
      store.reserveInFlight('agent-1', 'seat-1', 'sub-1', { kind: 'click_selector', selector: '#other' }).kind,
      'conflict',
    );
    store.record('agent-1', 'seat-1', 'sub-1', r1.payloadHash, {
      ok: true,
      seatId: 'seat-1',
      epoch: 3,
      docGen: 1,
      idempotencyKey: 'sub-1',
    });
    assert.equal(store.reserveInFlight('agent-1', 'seat-1', 'sub-1', act).kind, 'replay');
  });
});
