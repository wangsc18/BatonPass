import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalTerminalReason } from '@batonpass/protocol';
import { FloorArbiter } from '../src/floor-arbiter.js';

function emptyDelta() {
  return {
    coverage: 'complete' as const,
    changed: [],
    deleted: [],
    added: [],
    urlChanged: false,
    redactedCount: 0,
    capturedAt: Date.now(),
  };
}

describe('FloorArbiter (Codex Q2 5-state machine)', () => {
  it('runs full Agent -> TakingOver -> Human -> Reconciling -> Agent cycle with strict delta ack', () => {
    const cancelled: Array<{ seatId: string; reason: ApprovalTerminalReason }> = [];
    const arbiter = new FloorArbiter({
      onCancelPendingHolds: (seatId, reason) => cancelled.push({ seatId, reason }),
    });

    const s0 = arbiter.registerSeat({
      seatId: 'seat-1',
      seatInstanceId: 'inst-1',
      principalId: 'agent-A',
    });
    assert.equal(s0.state, 'Agent');
    assert.equal(s0.epoch, 1);
    assert.equal(s0.canAgentObserve, true);
    assert.equal(s0.canAgentAct, true);
    assert.equal(arbiter.checkActLease('seat-1', 'agent-A', 1).allowed, true);

    // 1. Synchronous takeover: Agent -> TakingOver
    const tk = arbiter.beginTakeover('seat-1', 'overlay_pointer');
    assert.equal(tk.snapshot.state, 'TakingOver');
    assert.equal(tk.snapshot.epoch, 2);
    assert.equal(tk.snapshot.canAgentObserve, false);
    assert.equal(tk.snapshot.canAgentAct, false);
    assert.deepEqual(cancelled, [{ seatId: 'seat-1', reason: 'human_takeover' }]);

    // During TakingOver, both observe and act (even with new epoch) are rejected
    assert.equal(arbiter.checkObserveLease('seat-1', 'agent-A').code, 'OBSERVATION_BLOCKED');
    assert.equal(arbiter.checkActLease('seat-1', 'agent-A', 1).code, 'TAKING_OVER');
    assert.equal(arbiter.checkActLease('seat-1', 'agent-A', 2).code, 'TAKING_OVER');

    // Stale confirmTakeover rejected
    assert.equal(arbiter.confirmTakeover('seat-1', 1, tk.focusSeq).ok, false);
    assert.equal(arbiter.confirmTakeover('seat-1', 2, tk.focusSeq + 1).ok, false);

    // Valid confirmTakeover: TakingOver -> Human
    const conf = arbiter.confirmTakeover('seat-1', 2, tk.focusSeq);
    assert.equal(conf.ok, true);
    assert.equal(conf.snapshot.state, 'Human');
    assert.equal(arbiter.checkObserveLease('seat-1', 'agent-A').code, 'OBSERVATION_BLOCKED');
    assert.equal(arbiter.checkActLease('seat-1', 'agent-A', 2).code, 'HUMAN_ACTIVE');

    // 2. Handoff: Human -> Reconciling
    const { snapshot: recSnap, delta } = arbiter.handoffToReconciling('seat-1', emptyDelta());
    assert.equal(recSnap.state, 'Reconciling');
    assert.equal(recSnap.epoch, 3);
    assert.equal(recSnap.pendingDeltaVersion, 1);
    assert.equal(delta.deltaVersion, 1);
    assert.equal(recSnap.canAgentObserve, true);
    assert.equal(recSnap.canAgentAct, false);

    // In Reconciling: Agent CAN observe, but CANNOT act even if it supplies new epoch=3!
    assert.equal(arbiter.checkObserveLease('seat-1', 'agent-A').allowed, true);
    const unackedAct = arbiter.checkActLease('seat-1', 'agent-A', 3);
    assert.equal(unackedAct.allowed, false);
    assert.equal(unackedAct.code, 'DELTA_UNACKED');
    assert.equal(unackedAct.pendingDelta?.deltaVersion, 1);

    // Wrong deltaVersion or wrong principal fails
    assert.equal(arbiter.ackDelta('seat-1', 'agent-A', 99).code, 'DELTA_VERSION_MISMATCH');
    assert.equal(arbiter.ackDelta('seat-1', 'agent-B', 1).code, 'FORBIDDEN_PRINCIPAL');

    // Exact ackDelta: Reconciling -> Agent
    const ack = arbiter.ackDelta('seat-1', 'agent-A', 1, 'inst-1');
    assert.equal(ack.ok, true);
    assert.equal(ack.floor.state, 'Agent');
    assert.equal(ack.floor.pendingDeltaVersion, null);
    assert.equal(ack.floor.ackedDeltaVersion, 1);
    assert.equal(ack.floor.canAgentAct, true);

    // Old epoch still rejected; current epoch=3 allowed
    assert.equal(arbiter.checkActLease('seat-1', 'agent-A', 1).code, 'FLOOR_PREEMPTED');
    assert.equal(arbiter.checkActLease('seat-1', 'agent-A', 3).allowed, true);
  });

  it('pauses seat A when human switches focus to seat B (A -> B single active human seat)', () => {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 'A', seatInstanceId: 'iA', principalId: 'p1' });
    arbiter.registerSeat({ seatId: 'B', seatInstanceId: 'iB', principalId: 'p1' });

    const tkA = arbiter.beginTakeover('A', 'overlay_pointer');
    assert.equal(arbiter.confirmTakeover('A', tkA.snapshot.epoch, tkA.focusSeq).ok, true);
    assert.equal(arbiter.getActiveHumanSeatId(), 'A');

    // Human clicks seat B -> A must immediately move to Paused, B enters TakingOver
    const tkB = arbiter.beginTakeover('B', 'overlay_pointer');
    assert.equal(tkB.pausedOtherSeatId, 'A');
    assert.equal(arbiter.getActiveHumanSeatId(), 'B');
    const snapA = arbiter.getSnapshot('A')!;
    assert.equal(snapA.state, 'Paused');
    assert.equal(snapA.canAgentObserve, false);
    assert.equal(snapA.canAgentAct, false);
    assert.equal(arbiter.checkActLease('A', 'p1', snapA.epoch).code, 'SEAT_PAUSED');

    // Confirming B succeeds; stale A focusSeq cannot confirm
    assert.equal(arbiter.confirmTakeover('B', tkB.snapshot.epoch, tkB.focusSeq).ok, true);
    assert.equal(arbiter.confirmTakeover('A', tkA.snapshot.epoch, tkA.focusSeq).ok, false);

    // Explicit resume of paused A goes Paused -> Reconciling -> Agent
    const { delta } = arbiter.handoffToReconciling('A', emptyDelta());
    assert.equal(arbiter.getSnapshot('A')!.state, 'Reconciling');
    assert.equal(arbiter.ackDelta('A', 'p1', delta.deltaVersion).ok, true);
    assert.equal(arbiter.getSnapshot('A')!.state, 'Agent');
  });

  it('transitions TakingOver -> Paused on failure and handles Reconciling -> TakingOver + docGen bumps', () => {
    const cancelled: ApprovalTerminalReason[] = [];
    const arbiter = new FloorArbiter({
      onCancelPendingHolds: (_id, reason) => cancelled.push(reason),
    });
    arbiter.registerSeat({ seatId: 's1', seatInstanceId: 'i1', principalId: 'p1' });

    // Timeout during takeover -> Paused
    arbiter.beginTakeover('s1', 'overlay_pointer');
    const paused = arbiter.failTakeover('s1', 'cdp_timeout');
    assert.equal(paused.state, 'Paused');
    assert.equal(paused.pauseReason, 'cdp_timeout');
    assert.equal(arbiter.checkObserveLease('s1', 'p1').allowed, false);

    // Resume into Reconciling, then human interrupts again -> TakingOver
    arbiter.handoffToReconciling('s1', emptyDelta());
    const tk2 = arbiter.beginTakeover('s1', 'manual_button');
    assert.equal(tk2.snapshot.state, 'TakingOver');

    // Confirm -> Handoff -> Ack -> bumpDocGen rejects stale docGen
    arbiter.confirmTakeover('s1', tk2.snapshot.epoch, tk2.focusSeq);
    const { delta } = arbiter.handoffToReconciling('s1', emptyDelta());
    const ack = arbiter.ackDelta('s1', 'p1', delta.deltaVersion);
    assert.equal(ack.ok, true);
    const docSnap = arbiter.bumpDocGen('s1');
    assert.equal(docSnap.docGen, 2);
    assert.equal(cancelled.includes('navigation'), true);
    assert.equal(arbiter.checkActLease('s1', 'p1', docSnap.epoch, 'i1', 1).code, 'STALE_DOC_GEN');
    assert.equal(arbiter.checkActLease('s1', 'p1', docSnap.epoch, 'i1', 2).allowed, true);
  });

  it('wakes floor.wait when human hands off to Reconciling', async () => {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 's1', seatInstanceId: 'i1', principalId: 'p1' });
    const tk = arbiter.beginTakeover('s1', 'overlay_pointer');
    arbiter.confirmTakeover('s1', tk.snapshot.epoch, tk.focusSeq);

    const waitPromise = arbiter.waitForChange('p1', {
      seatId: 's1',
      afterEpoch: tk.snapshot.epoch,
      timeoutMs: 2000,
    });
    setTimeout(() => {
      arbiter.handoffToReconciling('s1', emptyDelta());
    }, 20);

    const res = await waitPromise;
    assert.equal(res.timedOut, false);
    assert.equal(res.floor.state, 'Reconciling');
    assert.equal(res.pendingDelta?.deltaVersion, 1);
  });

  it('clears pendingDelta on Reconciling->TakingOver, blocks delta leak in non-observable states, guards stale failTakeover, and pauses on Reconciling navigation', async () => {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 's1', seatInstanceId: 'i1', principalId: 'p1' });

    // Move to Reconciling with a pendingDelta
    const tk1 = arbiter.beginTakeover('s1', 'overlay_pointer');
    arbiter.confirmTakeover('s1', tk1.snapshot.epoch, tk1.focusSeq);
    arbiter.handoffToReconciling('s1', emptyDelta());
    assert.equal(arbiter.getPendingDelta('s1')?.deltaVersion, 1);

    // Human interrupts Reconciling -> TakingOver: pendingDelta MUST be cleared & never leaked via waitForChange
    const tk2 = arbiter.beginTakeover('s1', 'overlay_pointer');
    assert.equal(arbiter.getPendingDelta('s1'), null);
    const waitInTakingOver = await arbiter.waitForChange('p1', {
      seatId: 's1',
      afterEpoch: 0,
      timeoutMs: 50,
    });
    assert.equal(waitInTakingOver.pendingDelta, null);

    // Stale failTakeover from old epoch/focusSeq MUST be ignored and NOT pause active takeover
    const ignored = arbiter.failTakeover('s1', 'stale_timeout', tk1.snapshot.epoch, tk1.focusSeq);
    assert.equal(ignored.state, 'TakingOver');
    // Valid confirm still succeeds
    assert.equal(arbiter.confirmTakeover('s1', tk2.snapshot.epoch, tk2.focusSeq).ok, true);
    // Calling failTakeover in Human state is also ignored
    assert.equal(arbiter.failTakeover('s1', 'late_timeout').state, 'Human');

    // Handoff to Reconciling, then navigation (bumpDocGen) invalidates pendingDelta -> Paused
    arbiter.handoffToReconciling('s1', emptyDelta());
    assert.equal(arbiter.getSnapshot('s1')?.state, 'Reconciling');
    const afterNav = arbiter.bumpDocGen('s1');
    assert.equal(afterNav.state, 'Paused');
    assert.equal(afterNav.pauseReason, 'navigation_during_reconciling');
    assert.equal(arbiter.getPendingDelta('s1'), null);
  });
});
