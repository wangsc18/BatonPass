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
  /** Optional sanitized identity of the Guest/Host agent session that emitted this step (Stage 6A). */
  agent?: AgentSessionIdentity;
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

// ---- Wave 5 · Stage 5B: Live Action Phase & Three-Position Collaborative Process Tree ----

/** Live execution phase of an active VM action shown on the host glass overlay & process tree. */
export type VmLiveActionPhase =
  | 'idle'
  | 'preview'
  | 'dispatched'
  | 'observed'
  | 'interrupted'
  | 'unknown';

/** Authoritative host-side live action telemetry reflecting interruptible preview vs dispatched execution. */
export interface VmLiveActionState {
  actionId: string;
  phase: VmLiveActionPhase;
  kind: string;
  label: string;
  source: VmTrajectorySource;
  cancellable: boolean;
  startedAt: number;
  updatedAt: number;
  appName?: string | null;
  /** Optional sanitized identity of the agent performing this live action (Stage 6A). */
  agent?: AgentSessionIdentity;
}

/**
 * Node durability & forkability classification in the collaborative process tree:
 * - `'marker'`: zero-pause, zero-disk-snapshot bookmark anchored to nearest sealed ancestor (`fileBaseNodeId`).
 * - `'sealed'`: verified APFS snapshot set across all active RW folders; safe to fork or diff directly.
 * - `'partial'`: incomplete/degraded checkpoint (cannot be forked directly; points to `fileBaseNodeId`).
 */
export type ProcessTreeNodeKind = 'marker' | 'sealed' | 'partial';

export type ProcessTreeNodeTrigger =
  | VmTimelineCheckpointTrigger
  | 'bookmark'
  | 'fork'
  | 'merge'
  | 'explore_slot'
  | 'host_copy_handback'
  | 'delivery';

export type ProcessTreeNodeRole =
  | 'normal'
  | 'explore_slot'
  | 'host_edit_handback'
  | 'merge_commit'
  | 'delivery_anchor';

export interface ProcessTreeNode {
  nodeId: string;
  branchId: string;
  parentNodeId: string | null;
  /** Additional parent node IDs merged into this node (true multi-parent DAG, Stage 7). */
  mergeParentNodeIds?: string[];
  /** Nearest forkable `'sealed'` ancestor (or self when `kind === 'sealed'`), null if none yet. */
  fileBaseNodeId: string | null;
  kind: ProcessTreeNodeKind;
  /** Semantic role of this node for unified Process Tree card rendering (Stage 7). */
  nodeRole?: ProcessTreeNodeRole;
  /** Optional exploration/merge slot ID associated with this node (Stage 7). */
  slotId?: string;
  /** Concise human-readable summary of a multi-node merge or host handback (Stage 7). */
  mergeSummary?: string;
  /** True when this node reflects an explicit human-verified handback or merge confirmation. */
  humanVerified?: boolean;
  seq: number;
  timestamp: number;
  label: string;
  note?: string;
  trigger: ProcessTreeNodeTrigger;
  checkpointId?: string;
  sharedFolderSnapshots: VmCheckpointFolderSnapshotRef[];
  changedFileCount: number;
  starred?: boolean;
  rejected?: boolean;
  pendingSealOnNextSave?: boolean;
  thumbnailBase64?: string;
  /** Timestamp (ms) when the node's desktop thumbnail was captured (Stage 6B). */
  thumbnailCapturedAt?: number;
  privacyRedacted?: boolean;
  /** Concise single-sentence human-readable summary of core events for hover preview (strictly sanitized). */
  coreEventSummary?: string;
  /** Up to 3 concise sanitized key event lines for hover card preview (zero host paths). */
  coreEvents?: string[];
  /** Up to 3 representative sanitized file or mount names for card preview badges. */
  keyFiles?: string[];
  /** Optional sanitized identity of the agent session attributed to this node (Stage 6A). */
  agent?: AgentSessionIdentity;
}

export type ProcessTreeBranchStatus = 'active' | 'draft' | 'saved' | 'archived';

export interface ProcessTreeBranch {
  branchId: string;
  label: string;
  parentBranchId: string | null;
  forkedFromNodeId: string | null;
  headNodeId: string | null;
  workspacePathSlug: string;
  /** Host-internal isolated CoW draft root directory; strictly stripped in sanitized exports. */
  draftRootPath?: string;
  status: ProcessTreeBranchStatus;
  /** Declared premise / hypothesis for this branch (M0-4). */
  premise?: string;
  /** Explicit human rejection reason when archiving/discarding this branch (M0-4). */
  rejectedReason?: string;
  /** Active exploration slot ID when this branch is mounted for parallel Harness exploration (Stage 7). */
  slotId?: string;
  /** Sanitized identity of the Harness exploring this branch (Stage 7). */
  assignedHarness?: AgentSessionIdentity;
  /** Distinguishes single-file candidate vs full CoW directory exploration slot (Stage 7). */
  exploreMode?: 'single_file_candidate' | 'directory_slot';
  createdAt: number;
}

/** Semantic chapter aggregating raw trajectory steps without mutating historical `step.id` values. */
export interface ProcessTreeEpisode {
  episodeId: string;
  branchId: string;
  source: VmTrajectorySource;
  appName?: string | null;
  title: string;
  startSeq: number;
  endSeq: number;
  startedAt: number;
  endedAt: number;
  stepCount: number;
  steps: VmRecordedStep[];
  nodeIds: string[];
}

export type ProcessTreeCandidateStatus = 'none' | 'draft_ready' | 'preview_ready';

/**
 * Decoupled three-position model separating:
 * 1. Inspection focus (`viewNodeId` / `viewBranchId`) — read-only, never interrupts live execution.
 * 2. Live execution head (`liveBranchId` / `liveHeadNodeId`) — authoritative VM workspace state.
 * 3. Candidate CoW draft (`candidateBranchId` / `candidateNodeId`) — isolated draft for comparison/forking.
 */
export interface ProcessTreeThreePositions {
  viewNodeId: string | null;
  viewBranchId: string | null;
  liveBranchId: string;
  liveHeadNodeId: string | null;
  workspaceGeneration: number;
  controlOwner: FloorSnapshot['state'];
  candidateBranchId: string | null;
  candidateNodeId: string | null;
  candidateStatus: ProcessTreeCandidateStatus;
}

/** Sanitized per-folder diff item inside a process tree comparison (strictly zero `hostPath`). */
export interface ProcessTreeFolderDiffItem {
  grantId: string;
  mountName: string;
  guestPath: string;
  added: string[];
  modified: string[];
  deleted: string[];
  skippedGit: boolean;
  unavailableReason?: string;
}

/** Sanitized cross-node or node-vs-live diff summary (strictly zero `hostPath`). */
export interface ProcessTreeBranchDiffSummary {
  fromNodeId: string;
  toNodeId: string | 'live';
  comparedAt: number;
  totalAdded: number;
  totalModified: number;
  totalDeleted: number;
  totalChanged: number;
  folders: ProcessTreeFolderDiffItem[];
}

/** Sanitized host-UI snapshot of the collaborative process tree (strictly zero `hostPath` / `draftRootPath`). */
export interface ProcessTreeState {
  version: 1;
  branches: ProcessTreeBranch[];
  nodes: ProcessTreeNode[];
  episodes: ProcessTreeEpisode[];
  positions: ProcessTreeThreePositions;
}

// ---- Stage 6A: Guest-Inside Agent Enablement (`bp` CLI / `bp mcp`), Baton Ask & Cross-Harness Relay ----

/** Sanitized session identity for an in-VM or external agent harness (e.g., `dsh`, `claude-code`, `codex`). */
export interface AgentSessionIdentity {
  agentId: string;
  harness: string;
  model?: string;
  label?: string;
}

/** Exact 20 whitelisted Guest->Host reverse RPC methods over full-duplex `AF_VSOCK:52910`. */
export const GUEST_CALL_METHODS = [
  'bp.ping',
  'bp.status',
  'bp.context',
  'bp.observe',
  'bp.act',
  'bp.exec',
  'bp.ack',
  'bp.ask',
  'bp.ask_submit',
  'bp.ask_status',
  'bp.ask_cancel',
  'bp.need_human',
  'bp.tree',
  'bp.tree.fork_explore',
  'bp.tree.list_slots',
  'bp.tree.compare',
  'bp.tree.propose_merge',
  'bp.tree.merge_status',
  'bp.tree.release_slot',
  'bp.milestone',
  'bp.relay.create',
  'bp.relay.list',
  'bp.relay.inspect',
  'bp.relay.claim',
  'bp.relay.complete',
  'bp.relay.cancel',
] as const;

export type GuestCallMethod = (typeof GUEST_CALL_METHODS)[number];

/** Guest->Host reverse RPC request frame (`AF_VSOCK` & vmhost->Electron NDJSON bridge). */
export interface GuestCallRequestFrame {
  type: 'guest_call';
  guestReqId: string;
  method: GuestCallMethod;
  params?: Record<string, unknown>;
  agent?: AgentSessionIdentity;
  /** Connection identifier attached by `batonpass-vmhost` when forwarding to Electron. */
  connId?: number;
}

/** Guest->Host cancellation frame emitted when the local `bp` client disconnects or Ctrl+Cs. */
export interface GuestCallCancelFrame {
  type: 'guest_cancel';
  guestReqId: string;
  connId?: number;
}

/** Host->Guest reply payload (`vm.guest_call_reply` UDS RPC & `host_reply` VSOCK frame). */
export type GuestCallReplyPayload =
  | {
      type?: 'host_reply';
      connId?: number;
      guestReqId: string;
      ok: true;
      result: unknown;
    }
  | {
      type?: 'host_reply';
      connId?: number;
      guestReqId: string;
      ok: false;
      code: string;
      error: string;
    };

export type BatonAskPreviewMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

/** Sanitized inline image preview attached to a `bp.ask` human choice card (strictly raster, never SVG). */
export interface BatonAskPreviewItem {
  label?: string;
  mimeType: BatonAskPreviewMimeType;
  base64: string;
}

export interface BatonAskOption {
  id: string;
  label: string;
  description?: string;
}

export type BatonAskKind = 'choice' | 'need_human';

/** Snapshot of branch/node/revision context at the moment an ask is created or resolved (Stage 6B P1-2). */
export interface BatonContextAnchor {
  branchId: string;
  anchorNodeId: string | null;
  workspaceRevision: number;
  candidateDigest?: string;
}

export interface BatonAskRequest {
  askId: string;
  guestReqId: string;
  kind: BatonAskKind;
  question: string;
  detail?: string;
  options: BatonAskOption[];
  allowCustomText: boolean;
  previews: BatonAskPreviewItem[];
  agent?: AgentSessionIdentity;
  originContext?: BatonContextAnchor;
  timeoutMs: number;
  createdAt: number;
  expiresAt: number;
  /** Host-only opaque nonce required to resolve the ask from trusted host UI (never sent to Guest). */
  trustedUiNonce?: string;
}

export type BatonAskResponseStatus =
  | 'answered'
  | 'takeover'
  | 'declined'
  | 'cancelled'
  | 'timeout';

export interface BatonAskResponse {
  askId: string;
  status: BatonAskResponseStatus;
  selectedOptionId?: string;
  selectedOptionLabel?: string;
  customText?: string;
  delta?: VmHumanDelta | null;
  originContext?: BatonContextAnchor;
  resolvedContext?: BatonContextAnchor;
  contextChanged?: boolean;
  staleReason?: string;
  answeredAt: number;
}

/** First-class provenance-tracked human decision record (Stage 6B). */
export type HumanDecisionSource =
  | 'human_ask'
  | 'human_pin'
  | 'human_edit'
  | 'human_cherrypick';

export type HumanDecisionProvenance =
  | 'human_verified'
  | 'system_observed'
  | 'agent_reported';

export type HumanDecisionScope =
  | 'this_task'
  | 'this_branch'
  | 'permanent_preference';

export type HumanDecisionStatus =
  | 'confirmed'
  | 'observed'
  | 'received'
  | 'applied'
  | 'verified'
  | 'conflict'
  | 'retracted';

export interface HumanDecisionRecord {
  decisionId: string;
  source: HumanDecisionSource;
  provenance: HumanDecisionProvenance;
  summary: string;
  targetObject?: string;
  /** Stable domain object identifier (e.g., `visitId:companyId` or canonical object ID, M0-3). */
  objectId?: string;
  value?: string;
  /** Optional task identifier linking decisions across branches of the same task (M0-3). */
  taskId?: string;
  branchId: string;
  anchorNodeId?: string | null;
  workspaceRevision?: number;
  scope: HumanDecisionScope;
  status: HumanDecisionStatus;
  /** Explicit human rationale or exception reason (M0-3). */
  reason?: string;
  evidence?: string;
  /** Optional expiration timestamp in ms; expired records surface in `attentionRequired` (M0-3). */
  expiresAt?: number;
  /** Optional newer decisionId that superseded this record (M0-3). */
  supersededBy?: string;
  createdAt: number;
  updatedAt: number;
}

/** Strictly separated decision buckets for host context & cross-harness handoff summaries (M0-2 / M0-3). */
export interface GroupedHumanDecisions {
  /** Strictly `provenance === 'human_verified'` with active confirmed status, unexpired, and unsuperseded. */
  verifiedConfirmed: HumanDecisionRecord[];
  /** System-observed edits (`provenance === 'system_observed'` or `status === 'observed'`), unexpired & unconflicted. */
  observedOnly: HumanDecisionRecord[];
  /** Conflicted, expired, or superseded decisions that require human/agent attention. */
  attentionRequired: HumanDecisionRecord[];
}

/** Sanitized file/directory reference inside a cross-harness relay baton (strictly guestPath, NEVER hostPath). */
export interface BatonArtifactRef {
  guestPath: string;
  label?: string;
  kind?: 'file' | 'directory' | 'note';
}

export type BatonHandoffStatus =
  | 'open'
  | 'claimed'
  | 'awaiting_human_review'
  | 'completed'
  | 'cancelled'
  | 'expired';

export interface BatonRelayTarget {
  harness?: string;
  role?: string;
  agentId?: string;
  model?: string;
}

/** Persistent cross-harness relay handoff baton (stored host-side `0o600`, strictly 0 `hostPath`). */
export interface BatonHandoffPackage {
  version: 1;
  batonId: string;
  status: BatonHandoffStatus;
  taskGoal: string;
  handoffSummary: string;
  branchId?: string;
  anchorNodeId?: string;
  fromAgent: AgentSessionIdentity;
  target?: BatonRelayTarget;
  claimedBy?: AgentSessionIdentity;
  artifacts: BatonArtifactRef[];
  humanDecisions: string[];
  /** First-class provenance-verified human decisions (strictly separated from `agentNotes`). */
  verifiedDecisions?: HumanDecisionRecord[];
  /** System-observed edits (strictly separated from `verifiedDecisions`, M0-3). */
  observedDecisions?: HumanDecisionRecord[];
  /** Conflicted, expired, or superseded decisions requiring attention (M0-3). */
  attentionDecisions?: HumanDecisionRecord[];
  /** Agent-reported contextual notes (strictly separated from verified human decisions). */
  agentNotes?: string[];
  constraints: string[];
  openQuestions: string[];
  acceptanceCriteria: string[];
  completionSummary?: string;
  completionArtifacts?: BatonArtifactRef[];
  cancelReason?: string;
  humanApprovalRequired?: boolean;
  createdAt: number;
  updatedAt: number;
  claimedAt?: number;
  completedAt?: number;
  cancelledAt?: number;
  expiresAt?: number;
}

export interface BatonRelaySummary {
  total: number;
  openCount: number;
  claimedCount: number;
  awaitingReviewCount?: number;
  completedCount: number;
  cancelledCount: number;
  expiredCount: number;
  openBatons: BatonHandoffPackage[];
  claimedBatons: BatonHandoffPackage[];
  awaitingReviewBatons?: BatonHandoffPackage[];
}

/** Reserved for Stage 6B cross-harness relay launcher adapters. */
export interface BatonRelayAdapterDescriptor {
  adapterId: string;
  harness: string;
  displayName: string;
  capabilities: Array<'cli' | 'mcp' | 'spawn' | 'attach' | 'resume'>;
  defaultCommand?: string;
  notes?: string;
}

/** Reserved for Stage 6B scoped sub-lease state when delegating work to another harness. */
export interface BatonSubLeaseState {
  subLeaseId: string;
  batonId: string;
  holder: AgentSessionIdentity;
  parentEpoch: number;
  branchId?: string;
  allowedGuestRoots?: string[];
  status: 'active' | 'released' | 'revoked' | 'expired';
  grantedAt: number;
  expiresAt?: number;
}

/** Sanitized exploration policy & active slot summary injected into `bp.context` (omitted when blinded). */
export interface BpContextExplorationSlotItem {
  slotId: string;
  branchId: string;
  branchLabel: string;
  guestPath: string;
  premise: string;
  harness?: string;
}

export interface BpContextExplorationSummary {
  enabled: boolean;
  activeSlotCount: number;
  maxConcurrentSlots: number;
  maxBranchesPerTask: number;
  allowMultiHarnessParallel: boolean;
  activeSlots: BpContextExplorationSlotItem[];
}

/** Active Layer 3 semantic merge staging slot injected into `bp.context` (omitted when blinded). */
export interface BpContextActiveMergeSlot {
  mergeId: string;
  status: 'open' | 'agent_submitted' | 'verified_ready';
  instruction: string;
  mountName: string;
  guestRootPath: string;
  mergeBriefGuestPath: string;
  writableOutputGuestPath: string;
  readOnlyInputPaths: Record<string, string>;
  expectedRelativeFiles: string[];
  submitHint: string;
}

/** Complete sanitized context payload returned by `bp.context` (+ ready-to-read `markdown` summary). */
export interface BpContextPayload {
  generatedAt: number;
  seatId: string;
  seatInstanceId: string;
  vmState: VmLifecycleState;
  guestConnected: boolean;
  guestPermissions: VmGuestPermissions;
  activeApp?: string | null;
  floor: FloorSnapshot;
  sharedFolders: VmSharedFolderPublicView[];
  pendingDelta?: VmHumanDelta | null;
  pendingRewind?: VmRewindDirective | null;
  spatialFences: VmSpatialFence[];
  activeDirectives: VmSpatialDirective[];
  membrane?: VmMembraneState;
  recentSteps: VmRecordedStep[];
  processTree?: {
    liveBranchId: string;
    liveBranchLabel?: string;
    liveHeadNodeId: string | null;
    recentNodes: ProcessTreeNode[];
  };
  /** Host exploration toggle & active parallel CoW slots (omitted while Human holds floor). */
  exploration?: BpContextExplorationSummary;
  /** Active Layer 3 semantic merge slot awaiting Harness deep fusion (omitted while blinded). */
  activeMergeSlot?: BpContextActiveMergeSlot | null;
  activeAsk?: {
    askId: string;
    kind: BatonAskKind;
    question: string;
    createdAt: number;
  } | null;
  relays: BatonRelaySummary;
  /** First-class provenance-verified human decisions active for the current branch/task (M0-2/M0-3). */
  verifiedDecisions?: HumanDecisionRecord[];
  /** System-observed edits active for the current branch/task (M0-2/M0-3). */
  observedDecisions?: HumanDecisionRecord[];
  /** Conflicted, expired, or superseded decisions requiring attention (M0-2/M0-3). */
  attentionDecisions?: HumanDecisionRecord[];
  markdown: string;
}
