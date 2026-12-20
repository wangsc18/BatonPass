/**
 * Controlled MCP Agent protocol contracts for the isolated macOS VM seat (`vm_macos`).
 *
 * Security boundaries:
 * - NEVER exposes host paths (`hostPath`), host clipboard, folder grants, VM install/expand/snapshot/delete,
 *   or human-only `approve` actions.
 * - All observation (`vm.observe`) is privacy-blinded while the human holds control (`Human` / `TakingOver`).
 * - All writes (`vm.act`, `vm.exec`) require an active `Agent` lease, current `epoch`, idempotency key,
 *   and explicit acknowledgment of `VmHumanDelta` (`vm.floor.ack_delta`) after human handback.
 */

import type { FloorSnapshot, LeaseCheckErrorCode } from './floor.js';
import type { FolderAccessMode, VmLifecycleState } from './vm.js';

export interface VmGuestPermissions {
  accessibility: boolean;
  screenRecording: boolean;
}

export interface VmDisplaySize {
  width: number;
  height: number;
  scale: number;
}

/** Sanitized shared folder view exposed to MCP Agents (strictly guest mount path, NEVER hostPath). */
export interface VmSharedFolderPublicView {
  mountName: string;
  guestPath: string;
  mode: FolderAccessMode;
}

export interface VmWindowInfo {
  windowId: number;
  ownerName: string;
  ownerPid: number;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
  isOnScreen: boolean;
  layer: number;
}

export interface VmAppInfo {
  name: string;
  bundleId?: string;
  pid: number;
  active: boolean;
  hidden: boolean;
}

export interface VmAxNode {
  role: string;
  subrole?: string;
  title?: string;
  label?: string;
  value?: string;
  redacted?: boolean;
  enabled?: boolean;
  focused?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
  children?: VmAxNode[];
}

export interface VmScreenshotInfo {
  mimeType: 'image/jpeg' | 'image/png';
  base64: string;
  displayWidth: number;
  displayHeight: number;
  imageWidth: number;
  imageHeight: number;
  scale: number;
}

/** Sanitized shared-folder change summary exposed to MCP Agents (strictly guestPath, NEVER hostPath). */
export interface VmFolderChangePublicItem {
  mountName: string;
  guestPath: string;
  changedCount: number;
  added: number;
  modified: number;
  deleted: number;
  skippedGit: boolean;
  updatedAt: number;
}

/** Structured summary of what changed while the human held control of the isolated macOS VM. */
export interface VmHumanDelta {
  deltaVersion: number;
  seatId: string;
  seatInstanceId: string;
  epoch: number;
  capturedAt: number;
  summary: string;
  beforeActiveApp?: string | null;
  afterActiveApp?: string | null;
  changedApps?: string[];
  changedWindows?: string[];
  folderChanges?: VmFolderChangePublicItem[];
  totalFolderChangedCount: number;
}

export interface VmAgentStatusResult {
  state: VmLifecycleState;
  guestConnected: boolean;
  guestPermissions: VmGuestPermissions;
  displaySize?: VmDisplaySize;
  activeApp?: string | null;
  sharedFolders: VmSharedFolderPublicView[];
  floor: FloorSnapshot;
  pendingDelta?: VmHumanDelta | null;
}

export type VmObserveChannel = 'screenshot' | 'windows' | 'ax' | 'apps';

export interface VmObserveParams {
  want?: VmObserveChannel[];
  /** Optional target max screenshot width in pixels (`320..1920`, default `1280`). */
  maxWidth?: number;
}

export interface VmObserveResult {
  seatId: string;
  seatInstanceId: string;
  epoch: number;
  state: FloorSnapshot['state'];
  displaySize?: VmDisplaySize;
  screenshot?: VmScreenshotInfo;
  windows?: VmWindowInfo[];
  apps?: VmAppInfo[];
  ax?: {
    appName?: string | null;
    bundleId?: string | null;
    nodes: VmAxNode[];
    truncated: boolean;
    redactedCount: number;
    permissionMissing?: boolean;
    note?: string;
  };
  pendingDelta?: VmHumanDelta | null;
}

export type VmKeyModifier = 'command' | 'control' | 'option' | 'shift';

export type VmActAction =
  | { kind: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { kind: 'double_click'; x: number; y: number; button?: 'left' | 'right' }
  | { kind: 'move'; x: number; y: number }
  | { kind: 'drag'; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number }
  | { kind: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: 'type'; text: string }
  | { kind: 'hotkey'; key: string; modifiers?: VmKeyModifier[] }
  | { kind: 'open_app'; app: string }
  | { kind: 'wait'; ms: number };

export interface VmActParams {
  seatInstanceId?: string;
  epoch: number;
  idempotencyKey: string;
  action: VmActAction;
}

export type VmAgentErrorCode =
  | LeaseCheckErrorCode
  | 'IDEMPOTENCY_CONFLICT'
  | 'ACTION_BLOCKED'
  | 'VM_UNAVAILABLE'
  | 'GUEST_DISCONNECTED'
  | 'PERMISSION_DENIED'
  | 'SCREEN_RECORDING_DENIED'
  | 'ACCESSIBILITY_DENIED'
  | 'COMMAND_DENIED'
  | 'APPROVAL_REJECTED'
  | 'APPROVAL_CANCELLED'
  | 'APPROVAL_TIMEOUT'
  | 'INVALID_TARGET'
  | 'INTERNAL_ERROR';

export interface VmActResult {
  ok: boolean;
  seatId: string;
  seatInstanceId?: string;
  epoch: number;
  idempotencyKey: string;
  replayedFromCache?: boolean;
  code?: VmAgentErrorCode;
  message?: string;
  snapshot?: FloorSnapshot;
  pendingDelta?: VmHumanDelta | null;
}

export type VmCommandRiskDecision = 'ALLOW' | 'HOLD' | 'DENY';
export type VmCommandRiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface VmCommandRiskAssessment {
  decision: VmCommandRiskDecision;
  ruleId: string;
  reason: string;
  riskLevel: VmCommandRiskLevel;
}

export interface VmExecParams {
  seatInstanceId?: string;
  epoch: number;
  idempotencyKey: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface VmExecResult {
  ok: boolean;
  seatId: string;
  seatInstanceId?: string;
  epoch: number;
  idempotencyKey: string;
  replayedFromCache?: boolean;
  decision?: VmCommandRiskDecision;
  risk?: VmCommandRiskAssessment;
  approvalTxId?: string;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  timedOut?: boolean;
  durationMs?: number;
  code?: VmAgentErrorCode;
  message?: string;
  snapshot?: FloorSnapshot;
  pendingDelta?: VmHumanDelta | null;
}

export interface VmFloorAckDeltaParams {
  deltaVersion: number;
  seatInstanceId?: string;
}

export interface VmFloorAckDeltaResult {
  ok: boolean;
  code?: LeaseCheckErrorCode | 'DELTA_VERSION_MISMATCH' | 'NOT_RECONCILING' | 'VM_UNAVAILABLE';
  message?: string;
  floor: FloorSnapshot;
}
