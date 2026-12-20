/**
 * M1 MCP tool protocol types & authenticated local UDS JSON-RPC contract.
 * Exposes ONLY M1-implemented Web seat capabilities.
 * - NO `approve` tool (human-only via trusted Commit Card UI).
 * - NO policy-relaxing parameters (e.g. no `policy_pack` selector).
 */

import type { ApprovalTransaction } from './approval.js';
import type {
  ControlField,
  FloorSnapshot,
  HumanDelta,
  LeaseCheckErrorCode,
} from './floor.js';
import type {
  VmActParams,
  VmActResult,
  VmAgentStatusResult,
  VmExecParams,
  VmExecResult,
  VmFloorAckDeltaParams,
  VmFloorAckDeltaResult,
  VmObserveParams,
  VmObserveResult,
} from './vm-agent.js';

export * from './vm-agent.js';

export type M1McpToolName =
  | 'seat.list'
  | 'seat.open'
  | 'seat.close'
  | 'observe'
  | 'act'
  | 'floor.status'
  | 'floor.wait'
  | 'floor.ack_delta'
  | 'outbox.list'
  | 'outbox.get'
  | 'vm.status'
  | 'vm.observe'
  | 'vm.act'
  | 'vm.exec'
  | 'vm.floor.ack_delta';

export interface SeatSummary {
  seatId: string;
  seatInstanceId: string;
  principalId: string;
  title: string;
  url: string;
  policyVersion: string;
  floor: FloorSnapshot;
}

export interface SeatOpenParams {
  /** Initial URL; must be allowed by the host-configured policy (cannot relax policy). */
  url?: string;
  title?: string;
}

export interface SeatOpenResult {
  seat: SeatSummary;
}

export interface SeatCloseParams {
  seatId: string;
}

export interface SeatCloseResult {
  closed: boolean;
  seatId: string;
  cleanup: {
    storageCleared: boolean;
    cacheCleared: boolean;
    authCacheCleared: boolean;
    proxyRevoked: boolean;
    holdsCancelled: number;
  };
}

export type ObserveChannel =
  | 'url'
  | 'title'
  | 'forms'
  | 'ax'
  | 'screenshot'
  | 'interactive';

export interface InteractiveElementBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface InteractiveElement {
  ref: string;
  tag: string;
  role: string | null;
  text: string;
  selector: string;
  bbox: InteractiveElementBBox;
  editable: boolean;
}

export interface ObserveParams {
  seatId: string;
  want?: ObserveChannel[];
}

export interface ObserveResult {
  seatId: string;
  seatInstanceId: string;
  epoch: number;
  docGen: number;
  state: FloorSnapshot['state'];
  url?: string;
  title?: string;
  forms?: {
    fields: ControlField[];
    coverage: 'complete' | 'partial';
    redactedCount: number;
    note?: string;
  };
  interactive?: {
    elements: InteractiveElement[];
    truncated: boolean;
    totalFound: number;
  };
  axSummary?: unknown;
  screenshotBase64?: string;
  pendingDelta?: HumanDelta | null;
}

export type KeyModifier = 'Alt' | 'Control' | 'Meta' | 'Shift';

export type ActAction =
  | { kind: 'navigate'; url: string }
  | { kind: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { kind: 'click_selector'; selector: string }
  | { kind: 'fill_field'; stableKey?: string; selector?: string; value: string }
  | { kind: 'type'; text: string }
  | { kind: 'press_key'; key: string; modifiers?: KeyModifier[] }
  | { kind: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: 'hover'; x: number; y: number }
  | { kind: 'drag'; fromX: number; fromY: number; toX: number; toY: number; steps?: number }
  | { kind: 'select_option'; selector?: string; stableKey?: string; value: string }
  | { kind: 'history'; direction: 'back' | 'forward' | 'reload' }
  | { kind: 'wait_for'; selector?: string; text?: string; timeoutMs?: number };

export interface ActParams {
  seatId: string;
  seatInstanceId?: string;
  epoch: number;
  docGen?: number;
  /** Required per-action idempotency key; same key + different payload is rejected. */
  idempotencyKey: string;
  action: ActAction;
}

export type ActErrorCode =
  | LeaseCheckErrorCode
  | 'IDEMPOTENCY_CONFLICT'
  | 'ACTION_BLOCKED'
  | 'INVALID_TARGET'
  | 'INTERNAL_ERROR';

export interface ActResult {
  ok: boolean;
  seatId: string;
  seatInstanceId?: string;
  epoch: number;
  docGen: number;
  idempotencyKey: string;
  replayedFromCache?: boolean;
  triggeredTxIds?: string[];
  code?: ActErrorCode;
  message?: string;
  snapshot?: FloorSnapshot;
  pendingDelta?: HumanDelta | null;
}

export interface FloorStatusParams {
  seatId: string;
}

export interface FloorStatusResult {
  floor: FloorSnapshot;
  pendingDelta: HumanDelta | null;
}

export interface FloorWaitParams {
  seatId: string;
  /** Wait until epoch > afterEpoch or pendingDeltaVersion > afterDeltaVersion or state matches. */
  afterEpoch?: number;
  afterDeltaVersion?: number;
  timeoutMs?: number;
}

export interface FloorWaitResult {
  timedOut: boolean;
  floor: FloorSnapshot;
  pendingDelta: HumanDelta | null;
}

export interface FloorAckDeltaParams {
  seatId: string;
  seatInstanceId?: string;
  deltaVersion: number;
}

export interface FloorAckDeltaResult {
  ok: boolean;
  code?: LeaseCheckErrorCode | 'DELTA_VERSION_MISMATCH' | 'NOT_RECONCILING';
  message?: string;
  floor: FloorSnapshot;
}

export interface OutboxListParams {
  seatId?: string;
}

export interface OutboxListResult {
  transactions: ApprovalTransaction[];
}

export interface OutboxGetParams {
  txId: string;
}

export interface OutboxGetResult {
  transaction: ApprovalTransaction | null;
}

/** Authenticated JSON-RPC 2.0 envelope over local Unix Domain Socket (bridge <-> app). */
export interface BatonPassIpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  token: string;
  method: M1McpToolName;
  params?: Record<string, unknown>;
}

export interface BatonPassIpcError {
  code: number;
  message: string;
  data?: {
    errorCode?: string;
    snapshot?: FloorSnapshot;
    pendingDelta?: HumanDelta | null;
  };
}

export interface BatonPassIpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: BatonPassIpcError;
}

/**
 * Runtime handler interface implemented by the BatonPass Electron host
 * and served via `BatonPassIpcServer` to authenticated MCP stdio bridge clients.
 */
export interface BatonPassBackend {
  seatList(principalId: string): Promise<{ seats: SeatSummary[] }>;
  seatOpen(principalId: string, params: SeatOpenParams): Promise<SeatOpenResult>;
  seatClose(principalId: string, params: SeatCloseParams): Promise<SeatCloseResult>;
  observe(principalId: string, params: ObserveParams): Promise<ObserveResult>;
  act(principalId: string, params: ActParams): Promise<ActResult>;
  floorStatus(principalId: string, params: FloorStatusParams): Promise<FloorStatusResult>;
  floorWait(principalId: string, params: FloorWaitParams): Promise<FloorWaitResult>;
  floorAckDelta(principalId: string, params: FloorAckDeltaParams): Promise<FloorAckDeltaResult>;
  outboxList(principalId: string, params: OutboxListParams): Promise<OutboxListResult>;
  outboxGet(principalId: string, params: OutboxGetParams): Promise<OutboxGetResult>;
  vmStatus?(principalId: string): Promise<VmAgentStatusResult>;
  vmObserve?(principalId: string, params: VmObserveParams): Promise<VmObserveResult>;
  vmAct?(principalId: string, params: VmActParams): Promise<VmActResult>;
  vmExec?(principalId: string, params: VmExecParams): Promise<VmExecResult>;
  vmFloorAckDelta?(
    principalId: string,
    params: VmFloorAckDeltaParams,
  ): Promise<VmFloorAckDeltaResult>;
}
