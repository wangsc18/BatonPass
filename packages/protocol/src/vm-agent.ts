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

export interface VmBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Normalized viewport rectangle with coordinates in `[0, 1]` (top-left origin). */
export interface VmNormalizedRect {
  nx: number;
  ny: number;
  nw: number;
  nh: number;
}

export type VmSpatialFenceKind = 'allow' | 'deny';

/** Human-drawn visual geofence stored authoritatively on the host glass layer (read-only to MCP Agents). */
export interface VmSpatialFence {
  id: string;
  kind: VmSpatialFenceKind;
  rect: VmNormalizedRect;
  pixelBounds?: VmBounds;
  label?: string;
  createdAt: number;
}

/** Sanitized visible Accessibility control discovered inside a human-drawn Sketch-to-Steer box. */
export interface VmSpatialRegionControl {
  role: string;
  label?: string;
  title?: string;
  bounds: VmBounds;
  enabled?: boolean;
}

/** Human-drawn spatial steering directive with optional sanitized AX controls inside the boxed region. */
export interface VmSpatialDirective {
  id: string;
  rect: VmNormalizedRect;
  pixelBounds?: VmBounds;
  instruction: string;
  controlsInBox: VmSpatialRegionControl[];
  status: 'pending' | 'acknowledged';
  createdAt: number;
  privacyRedacted?: boolean;
}

/** Deterministic geofence verdict produced by `evaluateVmSpatialGeofence` before AF_VSOCK dispatch. */
export interface VmSpatialGeofenceDecision {
  allowed: boolean;
  blockedBy?: 'deny_fence' | 'outside_allow_fence' | 'invalid_coords';
  fenceId?: string;
  fenceKind?: VmSpatialFenceKind;
  fenceLabel?: string;
  reason: string;
  attemptedPoint?: { x: number; y: number };
}

/** Sanitized record of a host file/folder APFS-cloned into the VM sandbox inbox (NEVER exposes hostPath). */
export interface VmMembraneDropItem {
  id: string;
  fileName: string;
  guestPath: string;
  isDirectory: boolean;
  sizeBytes: number;
  cloneMethod: 'apfs_clone' | 'copy_fallback';
  status: 'pending' | 'acknowledged';
  droppedAt: number;
}

/** Active co-edit safety lock on a shared host/VM file (strictly guestPath, NEVER hostPath). */
export interface VmCoEditLockItem {
  guestPath: string;
  mountName: string;
  relativePath: string;
  reason: 'editor_lock' | 'recent_save';
  lockedAt: number;
  expiresAt: number;
}

/** Sanitized live diff event emitted when the human edits a shared file on the host (NEVER exposes hostPath). */
export interface VmCoEditDiffEvent {
  id: string;
  guestPath: string;
  mountName: string;
  relativePath: string;
  changeType: 'added' | 'modified' | 'deleted';
  summary: string;
  diffPreview?: string;
  privacyRedacted?: boolean;
  status: 'pending' | 'acknowledged';
  capturedAt: number;
}

/** Read-only Permeable File Membrane state exposed to MCP Agents (strictly guest paths, NEVER hostPath). */
export interface VmMembraneState {
  inboxMountName: string;
  inboxGuestRoot: string;
  drops: VmMembraneDropItem[];
  activeLocks: VmCoEditLockItem[];
  recentDiffs: VmCoEditDiffEvent[];
}

export interface VmWindowInfo {
  windowId: number;
  ownerName: string;
  ownerPid: number;
  title: string;
  bounds: VmBounds;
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

/** Sanitized summary of the currently focused UI element inside the isolated macOS VM. */
export interface VmFocusedElementSummary {
  appName?: string | null;
  bundleId?: string | null;
  windowTitle?: string | null;
  role: string;
  subrole?: string;
  label?: string;
  title?: string;
  value?: string;
  redacted?: boolean;
  bounds?: VmBounds;
}

/** Sanitized visible text control snapshot captured from the frontmost macOS VM window. */
export interface VmTextSnapshotItem {
  appName?: string | null;
  role: string;
  label?: string;
  value: string;
  redacted?: boolean;
}

/** Semantic text diff item captured across human takeover -> handoff inside the isolated macOS VM. */
export interface VmTextChangeItem {
  appName: string;
  role: string;
  label: string;
  beforeValue: string;
  afterValue: string;
}

/** Authoritative source of a recorded semantic step inside the isolated macOS VM. */
export type VmTrajectorySource = 'human' | 'agent' | 'external_cua' | 'system';

/** Honest four-state recording status reflecting host ingestion + Guest confirmation (P0-5). */
export type VmTrajectoryRecordingStatus = 'off' | 'on' | 'pending_stop' | 'unknown';

/** Semantic action kinds captured by the unified trajectory engine (NEVER raw typing plaintext). */
export type VmTrajectoryStepKind =
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'drag'
  | 'scroll'
  | 'type_summary'
  | 'hotkey'
  | 'app_switch'
  | 'open_app'
  | 'exec'
  | 'file_change'
  | 'checkpoint'
  | 'rewind';

/** Sanitized semantic trajectory step (strictly zero hostPath, zero typed plaintext, zero password length). */
export interface VmRecordedStep {
  id: string;
  seq: number;
  timestamp: number;
  source: VmTrajectorySource;
  kind: VmTrajectoryStepKind;
  appName?: string | null;
  windowTitle?: string | null;
  targetRole?: string;
  targetLabel?: string;
  point?: { x: number; y: number };
  toPoint?: { x: number; y: number };
  hotkey?: string;
  charCount?: number;
  commandPreview?: string;
  summary: string;
  privacyRedacted?: boolean;
}

/** Sanitized APFS shared-folder snapshot reference bound to a timeline checkpoint (NEVER exposes hostPath). */
export interface VmCheckpointFolderSnapshotRef {
  grantId: string;
  mountName: string;
  guestPath: string;
  snapshotId: string;
  fileCount: number;
  method: 'apfs_clonefile' | 'copy_fallback';
}

export type VmTimelineCheckpointTrigger =
  | 'baseline'
  | 'handoff'
  | 'file_change'
  | 'agent_milestone'
  | 'manual'
  | 'pre_rewind';

/** Scrubber timeline checkpoint binding semantic trajectory seq to APFS shared-folder snapshots. */
export interface VmTimelineCheckpoint {
  checkpointId: string;
  seq: number;
  timestamp: number;
  label: string;
  trigger: VmTimelineCheckpointTrigger;
  stepId?: string;
  sharedFolderSnapshots: VmCheckpointFolderSnapshotRef[];
  changedFileCount: number;
  thumbnailBase64?: string;
  privacyRedacted?: boolean;
}

/** Synchronized memory rewind directive issued by the human on the host timeline (read-only to MCP Agents). */
export interface VmRewindDirective {
  rewindId: string;
  targetCheckpointId: string;
  targetSeq: number;
  targetLabel: string;
  restoredMountNames: string[];
  instruction?: string;
  workspaceRevision?: number;
  status: 'pending' | 'acknowledged';
  createdAt: number;
  acknowledgedAt?: number;
}

/** Read-only timeline summary exposed in `vm.status` / `vm.observe` (strictly omitted in Human/TakingOver states). */
export interface VmTimelineSummary {
  recordingEnabled: boolean;
  recordingStatus?: VmTrajectoryRecordingStatus;
  workspaceRevision?: number;
  recoveryRequired?: boolean;
  totalSteps: number;
  recentSteps: VmRecordedStep[];
  checkpoints: VmTimelineCheckpoint[];
  pendingRewind?: VmRewindDirective | null;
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
  beforeFocused?: VmFocusedElementSummary | null;
  afterFocused?: VmFocusedElementSummary | null;
  textChanges?: VmTextChangeItem[];
  pinnedHumanEdits?: string[];
  /** Sanitized 1-shot human demonstration recorded during takeover (<= 24 steps; zero passwords). */
  demonstration?: VmRecordedStep[];
  privacyRedacted?: boolean;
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
  spatialFences?: VmSpatialFence[];
  activeDirectives?: VmSpatialDirective[];
  membrane?: VmMembraneState;
  timeline?: VmTimelineSummary;
}

export type VmObserveChannel = 'screenshot' | 'windows' | 'ax' | 'apps' | 'focused';

export interface VmObserveParams {
  want?: VmObserveChannel[];
  /** Optional target max screenshot width in pixels (`320..1920`, default `1280`). */
  maxWidth?: number;
  /** Optional IDs of pending human spatial directives to acknowledge (read-only ack, no fence write). */
  ackDirectiveIds?: string[];
  /** Optional IDs of pending Permeable File Membrane drops to acknowledge. */
  ackDropIds?: string[];
  /** Optional IDs of pending host co-edit diff events to acknowledge. */
  ackCoEditIds?: string[];
  /** Optional rewindId acknowledging a pending human timeline rewind directive. */
  ackRewindId?: string;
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
  focusedElement?: VmFocusedElementSummary | null;
  textSnapshot?: VmTextSnapshotItem[];
  privacyRedacted?: boolean;
  pendingDelta?: VmHumanDelta | null;
  spatialFences?: VmSpatialFence[];
  activeDirectives?: VmSpatialDirective[];
  membrane?: VmMembraneState;
  timeline?: VmTimelineSummary;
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
  workspaceRevision?: number;
  idempotencyKey: string;
  action: VmActAction;
  /** Optional IDs of pending human spatial directives to acknowledge before acting. */
  ackDirectiveIds?: string[];
  /** Optional rewindId acknowledging a pending human timeline rewind directive. */
  ackRewindId?: string;
}

/** Read-only AX hit-test metadata returned by `guest.probe_point(x, y)` before native macOS clicks. */
export interface VmGuiClickProbe {
  found: boolean;
  role: string;
  subrole?: string;
  label?: string;
  title?: string;
  description?: string;
  help?: string;
  bounds?: VmBounds;
  enabled?: boolean;
  appName?: string | null;
  bundleId?: string | null;
  windowTitle?: string | null;
  isPasswordField?: boolean;
}

export type VmGuiRiskDecision = 'ALLOW' | 'HOLD';

/** Native macOS Stage A pre-click risk assessment produced by `assessVmGuiClickRisk`. */
export interface VmGuiRiskAssessment {
  decision: VmGuiRiskDecision;
  riskLevel: VmCommandRiskLevel;
  ruleId: string;
  reason: string;
  controlLabel?: string;
  appName?: string | null;
  bounds?: VmBounds;
}

export type VmAgentErrorCode =
  | LeaseCheckErrorCode
  | 'IDEMPOTENCY_CONFLICT'
  | 'ACTION_BLOCKED'
  | 'SPATIAL_FENCE_BLOCKED'
  | 'HUMAN_DIRECTIVE_PENDING'
  | 'REWIND_DIRECTIVE_PENDING'
  | 'HUMAN_TAKEOVER_ACTIVE'
  | 'DISCARDED_POST_TAKEOVER'
  | 'RECOVERY_REQUIRED'
  | 'VM_UNAVAILABLE'
  | 'GUEST_DISCONNECTED'
  | 'PERMISSION_DENIED'
  | 'SCREEN_RECORDING_DENIED'
  | 'ACCESSIBILITY_DENIED'
  | 'COMMAND_DENIED'
  | 'COEDIT_CONFLICT'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_REJECTED'
  | 'APPROVAL_CANCELLED'
  | 'APPROVAL_CANCELLED_TAKEOVER'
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
  decision?: VmGuiRiskDecision;
  approvalTxId?: string;
  risk?: VmGuiRiskAssessment;
  geofence?: VmSpatialGeofenceDecision;
  directives?: VmSpatialDirective[];
  code?: VmAgentErrorCode;
  message?: string;
  snapshot?: FloorSnapshot;
  pendingDelta?: VmHumanDelta | null;
  pendingRewind?: VmRewindDirective | null;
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
  workspaceRevision?: number;
  idempotencyKey: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /** Optional rewindId acknowledging a pending human timeline rewind directive. */
  ackRewindId?: string;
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
  coEditLock?: VmCoEditLockItem;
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
  pendingRewind?: VmRewindDirective | null;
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
