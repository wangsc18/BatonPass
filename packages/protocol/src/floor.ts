/**
 * Floor arbitration, human-takeover state machine, and form delta types.
 * Aligned with Codex PHASE_1_REVIEW.md Q2 & Q4.
 */

export type SeatState =
  | 'Agent'
  | 'TakingOver'
  | 'Human'
  | 'Reconciling'
  | 'Paused';

export type FloorOwner = 'AGENT' | 'HUMAN' | 'NONE';

export type TakeoverTrigger =
  | 'overlay_pointer'
  | 'overlay_wheel'
  | 'overlay_key'
  | 'manual_button'
  | 'external_focus';

export type LeaseCheckErrorCode =
  | 'FLOOR_PREEMPTED'
  | 'HUMAN_ACTIVE'
  | 'TAKING_OVER'
  | 'DELTA_UNACKED'
  | 'SEAT_PAUSED'
  | 'STALE_INSTANCE'
  | 'STALE_DOC_GEN'
  | 'STALE_FOCUS_SEQ'
  | 'OBSERVATION_BLOCKED'
  | 'SEAT_NOT_FOUND'
  | 'FORBIDDEN_PRINCIPAL';

export type ControlKind =
  | 'input'
  | 'textarea'
  | 'select'
  | 'contenteditable'
  | 'checkbox'
  | 'radio';

/**
 * Stable structural identity of an editable DOM control.
 * Avoids collapsing same-name controls or relying on fragile array indices alone.
 */
export interface ControlIdentity {
  /** Canonical deterministic key derived from framePath + formKey + domPath + kind + name + id. */
  stableKey: string;
  /** Frame path, e.g. "main" or "main>iframe[0]". */
  framePath: string;
  /** Enclosing form identifier (id / name / form[i] / "noform"). */
  formKey: string;
  /** Structural DOM path within frame, e.g. "form[0]>div[1]>input[0]". */
  domPath: string;
  kind: ControlKind;
  name: string;
  id: string;
  /** Safe human-readable label (aria-label / associated <label>), never a secret value. */
  label?: string;
}

export interface ControlField {
  identity: ControlIdentity;
  /** Normalized string value (already filtered against sensitive fields at collection time). */
  value: string;
  checked?: boolean;
  selectedText?: string;
  disabled?: boolean;
  readOnly?: boolean;
}

export interface FormSnapshot {
  url: string;
  docGen: number;
  fields: ControlField[];
  /** Number of sensitive controls skipped during collection (values never retained). */
  redactedCount: number;
  /** Coverage of extraction; partial if shadow DOM / OOPIF / canvas / truncation detected. */
  coverage: 'complete' | 'partial';
  note?: string;
  capturedAt: number;
}

export interface FormFieldChange {
  identity: ControlIdentity;
  before?: string;
  after?: string;
  beforeChecked?: boolean;
  afterChecked?: boolean;
}

export interface HumanDelta {
  deltaVersion: number;
  seatId: string;
  seatInstanceId: string;
  epoch: number;
  docGen: number;
  coverage: 'complete' | 'partial';
  changed: FormFieldChange[];
  deleted: FormFieldChange[];
  added: FormFieldChange[];
  urlBefore?: string;
  urlAfter?: string;
  urlChanged: boolean;
  redactedCount: number;
  note?: string;
  capturedAt: number;
}

export interface FloorSnapshot {
  seatId: string;
  seatInstanceId: string;
  epoch: number;
  globalFocusSeq: number;
  docGen: number;
  owner: FloorOwner;
  state: SeatState;
  /** Non-null while in Reconciling (or Paused with unacked delta); Agent MUST call ackDelta. */
  pendingDeltaVersion: number | null;
  ackedDeltaVersion: number;
  canAgentObserve: boolean;
  canAgentAct: boolean;
  pauseReason?: string;
  updatedAt: number;
}

export interface LeaseCheckResult {
  allowed: boolean;
  code?: LeaseCheckErrorCode;
  message?: string;
  snapshot?: FloorSnapshot;
  pendingDelta?: HumanDelta | null;
}
