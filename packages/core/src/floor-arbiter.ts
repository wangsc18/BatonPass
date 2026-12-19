import type {
  ApprovalTerminalReason,
  FloorAckDeltaResult,
  FloorOwner,
  FloorSnapshot,
  FloorWaitParams,
  FloorWaitResult,
  HumanDelta,
  LeaseCheckResult,
  SeatState,
  TakeoverTrigger,
} from '@batonpass/protocol';

export interface FloorArbiterHooks {
  /** Invoked synchronously when takeover / pause / close / nav must cancel pending HOLDs. */
  onCancelPendingHolds?: (seatId: string, reason: ApprovalTerminalReason) => void;
  /** Invoked whenever a seat transitions state. */
  onStateChange?: (snapshot: FloorSnapshot, prevState: SeatState) => void;
}

export interface RegisterSeatOptions {
  seatId: string;
  seatInstanceId: string;
  principalId: string;
  initialState?: 'Agent' | 'Paused';
}

export interface BeginTakeoverResult {
  ok: boolean;
  snapshot: FloorSnapshot;
  focusSeq: number;
  pausedOtherSeatId: string | null;
}

export interface ConfirmTakeoverResult {
  ok: boolean;
  reason?: string;
  snapshot: FloorSnapshot;
}

interface SeatRecord {
  seatId: string;
  seatInstanceId: string;
  principalId: string;
  epoch: number;
  docGen: number;
  globalFocusSeq: number;
  state: SeatState;
  owner: FloorOwner;
  deltaSeq: number;
  pendingDelta: HumanDelta | null;
  ackedDeltaVersion: number;
  pauseReason?: string;
  updatedAt: number;
}

interface WaiterEntry {
  seatId: string;
  afterEpoch?: number;
  afterDeltaVersion?: number;
  resolve: (result: FloorWaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_WAITERS_PER_SEAT = 32;
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;
const MAX_WAIT_TIMEOUT_MS = 60_000;

function ownerForState(state: SeatState): FloorOwner {
  if (state === 'Agent') return 'AGENT';
  if (state === 'TakingOver' || state === 'Human') return 'HUMAN';
  return 'NONE';
}

function canObserveInState(state: SeatState): boolean {
  return state === 'Agent' || state === 'Reconciling';
}

function canActInState(state: SeatState, pendingDelta: HumanDelta | null): boolean {
  return state === 'Agent' && pendingDelta === null;
}

/**
 * Authoritative single-writer floor arbiter implementing Codex PHASE_1_REVIEW Q2:
 *   Agent -> TakingOver -> Human -> Reconciling -> Agent
 *   TakingOver | Human | Reconciling -> Paused -> Reconciling -> Agent
 *
 * Key invariants:
 * - Synchronous lease & observation revocation on `beginTakeover` (no await).
 * - At most ONE seat can hold Human / TakingOver focus at any time (A->B pauses A).
 * - `Human` and `TakingOver` and `Paused` block ALL Agent observe & act calls.
 * - `Reconciling` allows observe but blocks `act` until explicit `ackDelta(deltaVersion)`,
 *   even if the caller supplies the new `epoch`.
 */
export class FloorArbiter {
  private readonly seats = new Map<string, SeatRecord>();
  private readonly hooks: FloorArbiterHooks;
  private readonly waiters = new Set<WaiterEntry>();
  private globalFocusSeq = 0;
  private activeHumanSeatId: string | null = null;

  constructor(hooks: FloorArbiterHooks = {}) {
    this.hooks = hooks;
  }

  getGlobalFocusSeq(): number {
    return this.globalFocusSeq;
  }

  getActiveHumanSeatId(): string | null {
    return this.activeHumanSeatId;
  }

  registerSeat(opts: RegisterSeatOptions): FloorSnapshot {
    if (this.seats.has(opts.seatId)) {
      throw new Error(`Seat "${opts.seatId}" is already registered`);
    }
    const state: SeatState = opts.initialState ?? 'Agent';
    const rec: SeatRecord = {
      seatId: opts.seatId,
      seatInstanceId: opts.seatInstanceId,
      principalId: opts.principalId,
      epoch: 1,
      docGen: 1,
      globalFocusSeq: this.globalFocusSeq,
      state,
      owner: ownerForState(state),
      deltaSeq: 0,
      pendingDelta: null,
      ackedDeltaVersion: 0,
      pauseReason: state === 'Paused' ? 'initial_paused' : undefined,
      updatedAt: Date.now(),
    };
    this.seats.set(opts.seatId, rec);
    return this.toSnapshot(rec);
  }

  unregisterSeat(seatId: string): boolean {
    const rec = this.seats.get(seatId);
    if (!rec) return false;
    if (this.activeHumanSeatId === seatId) {
      this.activeHumanSeatId = null;
    }
    this.hooks.onCancelPendingHolds?.(seatId, 'seat_closed');
    this.seats.delete(seatId);
    this.flushWaitersForRemovedSeat(seatId, this.toSnapshot(rec));
    return true;
  }

  getSnapshot(seatId: string): FloorSnapshot | null {
    const rec = this.seats.get(seatId);
    return rec ? this.toSnapshot(rec) : null;
  }

  getPendingDelta(seatId: string): HumanDelta | null {
    const rec = this.seats.get(seatId);
    if (!rec || !canObserveInState(rec.state)) return null;
    return rec.pendingDelta;
  }

  getPrincipalId(seatId: string): string | null {
    return this.seats.get(seatId)?.principalId ?? null;
  }

  listSnapshots(principalId?: string): FloorSnapshot[] {
    const out: FloorSnapshot[] = [];
    for (const rec of this.seats.values()) {
      if (principalId && rec.principalId !== principalId) continue;
      out.push(this.toSnapshot(rec));
    }
    return out;
  }

  /**
   * Synchronously revokes Agent write lease & observation right, increments epoch & globalFocusSeq,
   * pauses any other seat currently holding Human/TakingOver focus, and cancels pending HOLDs.
   */
  beginTakeover(seatId: string, _trigger: TakeoverTrigger): BeginTakeoverResult {
    const rec = this.requireSeat(seatId);
    let pausedOtherSeatId: string | null = null;

    // Enforce global single-human-focus invariant: A -> B puts A into Paused
    if (this.activeHumanSeatId && this.activeHumanSeatId !== seatId) {
      const other = this.seats.get(this.activeHumanSeatId);
      if (other && (other.state === 'Human' || other.state === 'TakingOver')) {
        pausedOtherSeatId = other.seatId;
        this.transitionToPaused(other, 'focus_moved_to_another_seat', 'human_takeover');
      }
      this.activeHumanSeatId = null;
    }

    const prevState = rec.state;
    this.globalFocusSeq += 1;
    rec.epoch += 1;
    rec.globalFocusSeq = this.globalFocusSeq;
    rec.state = 'TakingOver';
    rec.owner = 'HUMAN';
    // Clear any superseded Reconciling delta so it cannot leak during TakingOver/Human
    rec.pendingDelta = null;
    rec.pauseReason = undefined;
    rec.updatedAt = Date.now();
    this.activeHumanSeatId = seatId;

    // Synchronously cancel all pending HOLDs for this seat on human takeover
    this.hooks.onCancelPendingHolds?.(seatId, 'human_takeover');

    const snap = this.toSnapshot(rec);
    this.notifyStateChange(snap, prevState);
    this.wakeWaiters(rec);
    return {
      ok: true,
      snapshot: snap,
      focusSeq: rec.globalFocusSeq,
      pausedOtherSeatId,
    };
  }

  /**
   * Completes TakingOver -> Human ONLY if epoch, globalFocusSeq, and state still match.
   */
  confirmTakeover(
    seatId: string,
    expectedEpoch: number,
    expectedFocusSeq: number,
  ): ConfirmTakeoverResult {
    const rec = this.requireSeat(seatId);
    if (rec.state !== 'TakingOver') {
      return {
        ok: false,
        reason: `Expected TakingOver, got ${rec.state}`,
        snapshot: this.toSnapshot(rec),
      };
    }
    if (rec.epoch !== expectedEpoch) {
      return {
        ok: false,
        reason: `Stale epoch ${expectedEpoch} !== ${rec.epoch}`,
        snapshot: this.toSnapshot(rec),
      };
    }
    if (rec.globalFocusSeq !== expectedFocusSeq || this.globalFocusSeq !== expectedFocusSeq) {
      return {
        ok: false,
        reason: `Stale globalFocusSeq ${expectedFocusSeq} !== ${this.globalFocusSeq}`,
        snapshot: this.toSnapshot(rec),
      };
    }

    const prevState = rec.state;
    rec.state = 'Human';
    rec.owner = 'HUMAN';
    rec.updatedAt = Date.now();
    this.activeHumanSeatId = seatId;

    const snap = this.toSnapshot(rec);
    this.notifyStateChange(snap, prevState);
    this.wakeWaiters(rec);
    return { ok: true, snapshot: snap };
  }

  /**
   * Transitions TakingOver -> Paused on timeout, stale target, frozen page, or debugger detach.
   * When expectedEpoch / expectedFocusSeq are supplied, ignores stale failures from superseded takeovers.
   */
  failTakeover(
    seatId: string,
    reason: string,
    expectedEpoch?: number,
    expectedFocusSeq?: number,
  ): FloorSnapshot {
    const rec = this.requireSeat(seatId);
    if (rec.state !== 'TakingOver') {
      return this.toSnapshot(rec);
    }
    if (expectedEpoch !== undefined && rec.epoch !== expectedEpoch) {
      return this.toSnapshot(rec);
    }
    if (
      expectedFocusSeq !== undefined &&
      (rec.globalFocusSeq !== expectedFocusSeq || this.globalFocusSeq !== expectedFocusSeq)
    ) {
      return this.toSnapshot(rec);
    }
    return this.transitionToPaused(rec, reason, 'internal_error');
  }

  /**
   * Transitions any seat into Paused (stops observation & write, cancels pending HOLDs).
   */
  pauseSeat(
    seatId: string,
    reason: string,
    cancelReason: ApprovalTerminalReason = 'policy_revoked',
  ): FloorSnapshot {
    const rec = this.requireSeat(seatId);
    return this.transitionToPaused(rec, reason, cancelReason);
  }

  /**
   * Increments docGen on main-frame navigation and cancels stale pending HOLDs bound to old docGen.
   * If navigation occurs during Reconciling, invalidates the stale delta and pauses the seat.
   */
  bumpDocGen(seatId: string): FloorSnapshot {
    const rec = this.requireSeat(seatId);
    rec.docGen += 1;
    rec.updatedAt = Date.now();
    if (rec.state === 'Reconciling') {
      rec.pendingDelta = null;
      return this.transitionToPaused(rec, 'navigation_during_reconciling', 'navigation');
    }
    this.hooks.onCancelPendingHolds?.(seatId, 'navigation');
    const snap = this.toSnapshot(rec);
    this.wakeWaiters(rec);
    return snap;
  }

  /**
   * Human -> Reconciling (or Paused -> Reconciling on explicit resume).
   * Assigns a fresh monotonic `deltaVersion` and locks `pendingDelta`.
   * Agent may now observe, but CANNOT act until calling `ackDelta(seatId, principalId, deltaVersion)`.
   */
  handoffToReconciling(
    seatId: string,
    deltaPayload: Omit<HumanDelta, 'deltaVersion' | 'seatId' | 'seatInstanceId' | 'epoch' | 'docGen'>,
  ): { snapshot: FloorSnapshot; delta: HumanDelta } {
    const rec = this.requireSeat(seatId);
    if (rec.state !== 'Human' && rec.state !== 'Paused') {
      throw new Error(
        `Cannot handoff seat "${seatId}" to Reconciling from state "${rec.state}"`,
      );
    }

    const prevState = rec.state;
    if (this.activeHumanSeatId === seatId) {
      this.activeHumanSeatId = null;
    }

    rec.epoch += 1;
    rec.deltaSeq += 1;
    rec.state = 'Reconciling';
    rec.owner = 'NONE';
    rec.pauseReason = undefined;
    rec.updatedAt = Date.now();

    const delta: HumanDelta = {
      ...deltaPayload,
      deltaVersion: rec.deltaSeq,
      seatId: rec.seatId,
      seatInstanceId: rec.seatInstanceId,
      epoch: rec.epoch,
      docGen: rec.docGen,
    };
    rec.pendingDelta = delta;

    const snap = this.toSnapshot(rec);
    this.notifyStateChange(snap, prevState);
    this.wakeWaiters(rec);
    return { snapshot: snap, delta };
  }

  /**
   * Reconciling -> Agent ONLY after explicit acknowledgement of exact pending `deltaVersion`.
   */
  ackDelta(
    seatId: string,
    principalId: string,
    deltaVersion: number,
    seatInstanceId?: string,
  ): FloorAckDeltaResult {
    const rec = this.seats.get(seatId);
    if (!rec) {
      throw new Error(`Seat "${seatId}" not found`);
    }
    if (rec.principalId !== principalId) {
      return {
        ok: false,
        code: 'FORBIDDEN_PRINCIPAL',
        message: `Principal "${principalId}" does not own seat "${seatId}"`,
        floor: this.toSnapshot(rec),
      };
    }
    if (seatInstanceId !== undefined && seatInstanceId !== rec.seatInstanceId) {
      return {
        ok: false,
        code: 'STALE_INSTANCE',
        message: `Stale seatInstanceId "${seatInstanceId}"`,
        floor: this.toSnapshot(rec),
      };
    }
    if (rec.state !== 'Reconciling' || rec.pendingDelta === null) {
      return {
        ok: false,
        code: 'NOT_RECONCILING',
        message: `Seat "${seatId}" is in state "${rec.state}", not Reconciling`,
        floor: this.toSnapshot(rec),
      };
    }
    if (rec.pendingDelta.deltaVersion !== deltaVersion) {
      return {
        ok: false,
        code: 'DELTA_VERSION_MISMATCH',
        message: `Expected deltaVersion ${rec.pendingDelta.deltaVersion}, got ${deltaVersion}`,
        floor: this.toSnapshot(rec),
      };
    }

    const prevState = rec.state;
    rec.ackedDeltaVersion = deltaVersion;
    rec.pendingDelta = null;
    rec.state = 'Agent';
    rec.owner = 'AGENT';
    rec.updatedAt = Date.now();

    const snap = this.toSnapshot(rec);
    this.notifyStateChange(snap, prevState);
    this.wakeWaiters(rec);
    return { ok: true, floor: snap };
  }

  /**
   * Checks whether `principalId` is allowed to observe `seatId` right now.
   * Strictly denied in TakingOver, Human, and Paused.
   */
  checkObserveLease(seatId: string, principalId: string): LeaseCheckResult {
    const rec = this.seats.get(seatId);
    if (!rec) {
      return { allowed: false, code: 'SEAT_NOT_FOUND', message: `Seat "${seatId}" not found` };
    }
    if (rec.principalId !== principalId) {
      return {
        allowed: false,
        code: 'FORBIDDEN_PRINCIPAL',
        message: `Principal "${principalId}" does not own seat "${seatId}"`,
      };
    }
    const snap = this.toSnapshot(rec);
    if (!snap.canAgentObserve) {
      return {
        allowed: false,
        code: 'OBSERVATION_BLOCKED',
        message: `Observation blocked while seat "${seatId}" is in state "${rec.state}"`,
        snapshot: snap,
      };
    }
    return { allowed: true, snapshot: snap, pendingDelta: rec.pendingDelta };
  }

  /**
   * Checks whether `principalId` holds a valid write lease for `seatId` at `expectedEpoch`.
   * Rejects stale epoch, stale instance, stale docGen, Human/TakingOver/Paused states,
   * and Reconciling (unacked delta) even if `expectedEpoch === rec.epoch`.
   */
  checkActLease(
    seatId: string,
    principalId: string,
    expectedEpoch: number,
    expectedSeatInstanceId?: string,
    expectedDocGen?: number,
  ): LeaseCheckResult {
    const rec = this.seats.get(seatId);
    if (!rec) {
      return { allowed: false, code: 'SEAT_NOT_FOUND', message: `Seat "${seatId}" not found` };
    }
    if (rec.principalId !== principalId) {
      return {
        allowed: false,
        code: 'FORBIDDEN_PRINCIPAL',
        message: `Principal "${principalId}" does not own seat "${seatId}"`,
      };
    }
    const snap = this.toSnapshot(rec);

    if (expectedSeatInstanceId !== undefined && expectedSeatInstanceId !== rec.seatInstanceId) {
      return {
        allowed: false,
        code: 'STALE_INSTANCE',
        message: `Stale seatInstanceId "${expectedSeatInstanceId}"`,
        snapshot: snap,
      };
    }
    if (rec.state === 'TakingOver') {
      return {
        allowed: false,
        code: 'TAKING_OVER',
        message: 'Human takeover in progress',
        snapshot: snap,
      };
    }
    if (rec.state === 'Human') {
      return {
        allowed: false,
        code: 'HUMAN_ACTIVE',
        message: 'Human currently holds floor control',
        snapshot: snap,
      };
    }
    if (rec.state === 'Paused') {
      return {
        allowed: false,
        code: 'SEAT_PAUSED',
        message: `Seat is paused (${rec.pauseReason ?? 'unspecified'})`,
        snapshot: snap,
      };
    }
    if (rec.state === 'Reconciling' || rec.pendingDelta !== null) {
      return {
        allowed: false,
        code: 'DELTA_UNACKED',
        message: `Must call floor.ack_delta(deltaVersion=${rec.pendingDelta?.deltaVersion ?? '?'}) before acting`,
        snapshot: snap,
        pendingDelta: rec.pendingDelta,
      };
    }
    if (expectedEpoch !== rec.epoch) {
      return {
        allowed: false,
        code: 'FLOOR_PREEMPTED',
        message: `Stale epoch ${expectedEpoch} (current: ${rec.epoch})`,
        snapshot: snap,
      };
    }
    if (expectedDocGen !== undefined && expectedDocGen !== rec.docGen) {
      return {
        allowed: false,
        code: 'STALE_DOC_GEN',
        message: `Stale docGen ${expectedDocGen} (current: ${rec.docGen})`,
        snapshot: snap,
      };
    }

    return { allowed: true, snapshot: snap, pendingDelta: null };
  }

  /**
   * Bounded async wait for epoch / delta progression (backing `floor.wait`).
   */
  waitForChange(principalId: string, params: FloorWaitParams): Promise<FloorWaitResult> {
    const rec = this.seats.get(params.seatId);
    if (!rec) {
      return Promise.reject(new Error(`Seat "${params.seatId}" not found`));
    }
    if (rec.principalId !== principalId) {
      return Promise.reject(new Error(`Forbidden principal "${principalId}"`));
    }

    if (this.waitConditionMet(rec, params.afterEpoch, params.afterDeltaVersion)) {
      return Promise.resolve({
        timedOut: false,
        floor: this.toSnapshot(rec),
        pendingDelta: canObserveInState(rec.state) ? rec.pendingDelta : null,
      });
    }

    let seatWaiterCount = 0;
    for (const w of this.waiters) {
      if (w.seatId === params.seatId) seatWaiterCount += 1;
    }
    if (seatWaiterCount >= MAX_WAITERS_PER_SEAT) {
      return Promise.reject(new Error(`Too many concurrent waiters on seat "${params.seatId}"`));
    }

    const timeoutMs = Math.min(
      Math.max(10, params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
      MAX_WAIT_TIMEOUT_MS,
    );

    return new Promise<FloorWaitResult>((resolve) => {
      const entry: WaiterEntry = {
        seatId: params.seatId,
        afterEpoch: params.afterEpoch,
        afterDeltaVersion: params.afterDeltaVersion,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(entry);
          const cur = this.seats.get(params.seatId);
          resolve({
            timedOut: true,
            floor: cur ? this.toSnapshot(cur) : this.toSnapshot(rec),
            pendingDelta: cur && canObserveInState(cur.state) ? cur.pendingDelta : null,
          });
        }, timeoutMs),
      };
      entry.timer.unref?.();
      this.waiters.add(entry);
    });
  }

  private transitionToPaused(
    rec: SeatRecord,
    reason: string,
    cancelReason: ApprovalTerminalReason,
  ): FloorSnapshot {
    const prevState = rec.state;
    if (this.activeHumanSeatId === rec.seatId) {
      this.activeHumanSeatId = null;
    }
    this.globalFocusSeq += 1;
    rec.epoch += 1;
    rec.globalFocusSeq = this.globalFocusSeq;
    rec.state = 'Paused';
    rec.owner = 'NONE';
    rec.pendingDelta = null;
    rec.pauseReason = reason;
    rec.updatedAt = Date.now();

    this.hooks.onCancelPendingHolds?.(rec.seatId, cancelReason);

    const snap = this.toSnapshot(rec);
    this.notifyStateChange(snap, prevState);
    this.wakeWaiters(rec);
    return snap;
  }

  private waitConditionMet(
    rec: SeatRecord,
    afterEpoch?: number,
    afterDeltaVersion?: number,
  ): boolean {
    if (afterEpoch !== undefined && rec.epoch > afterEpoch) return true;
    if (
      afterDeltaVersion !== undefined &&
      rec.pendingDelta !== null &&
      rec.pendingDelta.deltaVersion > afterDeltaVersion
    ) {
      return true;
    }
    if (afterEpoch === undefined && afterDeltaVersion === undefined) {
      return rec.state === 'Reconciling' || rec.state === 'Agent' || rec.state === 'Paused';
    }
    return false;
  }

  private wakeWaiters(rec: SeatRecord): void {
    for (const entry of [...this.waiters]) {
      if (entry.seatId !== rec.seatId) continue;
      if (this.waitConditionMet(rec, entry.afterEpoch, entry.afterDeltaVersion)) {
        clearTimeout(entry.timer);
        this.waiters.delete(entry);
        entry.resolve({
          timedOut: false,
          floor: this.toSnapshot(rec),
          pendingDelta: canObserveInState(rec.state) ? rec.pendingDelta : null,
        });
      }
    }
  }

  private flushWaitersForRemovedSeat(seatId: string, lastSnapshot: FloorSnapshot): void {
    for (const entry of [...this.waiters]) {
      if (entry.seatId !== seatId) continue;
      clearTimeout(entry.timer);
      this.waiters.delete(entry);
      entry.resolve({
        timedOut: true,
        floor: lastSnapshot,
        pendingDelta: null,
      });
    }
  }

  private notifyStateChange(snapshot: FloorSnapshot, prevState: SeatState): void {
    this.hooks.onStateChange?.(snapshot, prevState);
  }

  private requireSeat(seatId: string): SeatRecord {
    const rec = this.seats.get(seatId);
    if (!rec) throw new Error(`Seat "${seatId}" not found`);
    return rec;
  }

  private toSnapshot(rec: SeatRecord): FloorSnapshot {
    return {
      seatId: rec.seatId,
      seatInstanceId: rec.seatInstanceId,
      epoch: rec.epoch,
      globalFocusSeq: rec.globalFocusSeq,
      docGen: rec.docGen,
      owner: rec.owner,
      state: rec.state,
      pendingDeltaVersion: rec.pendingDelta ? rec.pendingDelta.deltaVersion : null,
      ackedDeltaVersion: rec.ackedDeltaVersion,
      canAgentObserve: canObserveInState(rec.state),
      canAgentAct: canActInState(rec.state, rec.pendingDelta),
      pauseReason: rec.pauseReason,
      updatedAt: rec.updatedAt,
    };
  }
}
