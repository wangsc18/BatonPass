import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  safeStorage,
  screen,
  shell,
  systemPreferences,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron';
import type {
  AgentMergeStagingSlotPublicView,
  AgentSessionIdentity,
  ExplorationPolicyConfig,
  ExplorationSlotPublicView,
  FolderAccessMode,
  FolderChangeWatchItem,
  FolderHandoffBrief,
  MultiNodeMergePlan,
  ProcessTreeBranchDiffSummary,
  ProcessTreeNode,
  ProcessTreeState,
  SharedFolderGrant,
  StewardPublicSnapshot,
  VmAutoPlan,
  VmCheckpointFolderSnapshotRef,
  VmDiskSnapshotMeta,
  VmHostProfile,
  VmLifecycleState,
  VmLiveActionState,
  VmMicPermissionStatus,
  VmProgressInfo,
  VmRestoreImageInfo,
  VmRewindDirective,
  VmStatusSnapshot,
  VmTimelineCheckpoint,
  VmTimelineCheckpointTrigger,
  VmTrajectoryRecordingStatus,
  VmWindowMode,
} from '@batonpass/protocol';
import {
  ApfsFolderTimeMachine,
  BatonAskManager,
  BatonRelayStore,
  buildFolderHandoffBrief,
  buildMultiFolderHandoffBrief,
  CoEditMembraneTracker,
  computeVmAutoPlan,
  DEFAULT_VM_STORAGE_ROOT,
  DesiredMountTable,
  ensureMembraneInboxDir,
  ExplorationSlotManager,
  FolderGrantStore,
  HumanDecisionStore,
  ingestHostPathsIntoMembraneInbox,
  MEMBRANE_INBOX_MOUNT_NAME,
  MultiNodeMergeOrchestrator,
  ProcessTreeStore,
  resolveMembraneInboxDir,
  sanitizeMultiNodeMergePlanForPublic,
  SharedFolderChangeRadar,
  VmDiskSnapshotManager,
  WorkspaceCoordinator,
  type FolderHandoffBuildInput,
  type MultiNodeConflictResolutionInput,
  type RawGuestTrajectoryEvent,
  type UpdateStewardPolicyInput,
  type UserShareMountInput,
  type WorkspaceRestoreResult,
} from '@batonpass/core';
import { BATONPASS_UI_ORIGIN } from './protocol-scheme.js';
import type {
  GlassDockViewportEvent,
  GlassVmDisplaySnapshot,
  GlassVmUiActionKind,
  VmAgentBridge,
} from './seat-manager.js';
import {
  sanitizeOverlayText,
  shouldRedactCheckpointThumbnail,
  VM_GUEST_SHARED_ROOT,
  VmAgentController,
  type VmAgentOverlayPayload,
  type VmSpatialOverlayPayload,
} from './vm-agent-controller.js';
import { BatonAskCardHost } from './baton-ask-card.js';
import { CollabDeskHost } from './collab-desk-host.js';
import {
  CollabLandingService,
  sanitizeHostCopySessionForUi,
  type SanitizedHostCopySessionView,
} from './collab-landing-service.js';
import { StewardHostService } from './steward-host-service.js';
import { VmCommitCardHost } from './vm-commit-card.js';
import { stripHostSecretsForGuest, VmGuestCallRouter } from './vm-guest-call-router.js';
import {
  buildInitialVmFolders,
  buildVmConfigOptions,
  buildVmDockFramePayload,
  buildVmMoreMenuItems,
  buildVmRpcRequestLine,
  captureHostTreeThumbnailWithDeps,
  computeAllowedVmStorageDirs,
  computeDiskExpandOptions,
  computeVmActionAvailability,
  computeVmConfigEditMode,
  executeProcessTreeBranchTransition,
  expandVmSparseDiskOnDisk,
  formatFileChangeCheckpointLabel,
  getVmDiskWarning,
  GUEST_APFS_RESIZE_COMMAND,
  inspectDirtySharedFoldersAsync,
  inspectVmBundleOnDisk,
  isNoisyAutoCheckpointPath,
  isSystemInboxGrantPath,
  isTimelineSenderAllowed,
  isVmStudioSenderAllowed,
  listWorkspaceFilesInGrants,
  type InspectDirtySharedFoldersResult,
  type WorkspaceFileShortEntry,
  matchVmConfigPreset,
  MAX_DISK_GB,
  MIN_DISK_GB,
  parseVmHostNdjsonLine,
  parseVmRpcResponseLine,
  recordObservedHandoffEdits,
  resolveVmBinaryPaths,
  runDecoupledHumanTakeover,
  toVmProgress,
  updateVmBundleConfigOnDisk,
  validateVmCustomConfig,
  type VmActionAvailability,
  type VmBinaryPaths,
  type VmConfigEditMode,
  type VmConfigOptionsPayload,
  type VmDockFramePayload,
  type VmPresetKey,
  type VmSelectedConfig,
  type VmSpatialToolKind,
  type ProcessTreeBranchTransitionResult,
} from './vm-studio-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_VM_ID = 'default-macos';
const DEFAULT_VM_NAME = 'BatonPass Isolated macOS';
const AUTO_FILE_CHECKPOINT_DEBOUNCE_MS = 3_000;
const AUTO_FILE_CHECKPOINT_MAX_WAIT_MS = 15_000;
const AGENT_EXEC_DIRTY_CHECK_DELAY_MS = 450;
const REWIND_FSEVENT_SUPPRESS_MS = 2_500;
const GUEST_WRITER_QUIESCE_TIMEOUT_MS = 3_000;

export interface VmLastDiskExpandInfo {
  previousGb: number;
  newGb: number;
  recoveryRelocated: boolean;
  freedGapBytes: number;
  backupSnapshotId: string;
  expandedAt: number;
  guestCommand: string;
}

export interface VmStudioPayload {
  vm: VmStatusSnapshot;
  vmInstalled: boolean;
  profile: VmHostProfile | null;
  restoreImage: VmRestoreImageInfo | null;
  plan: VmAutoPlan | null;
  configOptions: VmConfigOptionsPayload;
  selectedConfig: VmSelectedConfig;
  configEditMode: VmConfigEditMode;
  diskWarning: string | null;
  diskExpandOptions: number[];
  needsRecoveryRelocation: boolean;
  trailingFreeBytes: number;
  lastDiskExpandInfo: VmLastDiskExpandInfo | null;
  vmSnapshots: VmDiskSnapshotMeta[];
  folderChanges: FolderChangeWatchItem[];
  totalChangedCount: number;
  availability: VmActionAvailability;
  vmHostBinaryReady: boolean;
  cloneBinaryReady: boolean;
  guestAgent: {
    connected: boolean;
    permissions: { accessibility: boolean; screenRecording: boolean };
    displaySize?: { width: number; height: number; scale: number };
    toolsDirReady: boolean;
    floorState: string;
    hasActiveHold: boolean;
  };
}

export interface VmSummaryForTray {
  state: VmLifecycleState;
  windowMode: VmWindowMode;
  folderChangedCount: number;
}

export interface VmManagerOptions {
  workspaceRoot?: string;
  principalId?: string;
  onSummaryChange?: (summary: VmSummaryForTray) => void;
  onDisplaySnapshotChange?: (snapshot: GlassVmDisplaySnapshot) => void;
  onRequestActivateMacosSurface?: () => void;
  onRequestRestoreHostFocus?: () => void;
  isTrustedGlassSender?: (senderId: number, senderFrame: unknown) => boolean;
}

function preloadPath(filename: string): string {
  return path.join(__dirname, 'preload', filename);
}

function execFileJson(
  bin: string,
  args: string[],
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      const trimmed = stdout.trim();
      if (trimmed.startsWith('{')) {
        try {
          resolve(JSON.parse(trimmed) as Record<string, unknown>);
          return;
        } catch {}
      }
      if (err) {
        reject(new Error(stderr.trim() || err.message));
        return;
      }
      reject(new Error(`Unexpected non-JSON output from ${path.basename(bin)}`));
    });
  });
}

function buildFallbackHostProfile(): VmHostProfile {
  return {
    arch: process.arch,
    osVersion: os.release(),
    cpuCores: Math.max(1, os.cpus().length),
    memoryBytes: os.totalmem(),
    freeDiskBytes: 0,
    virtualizationSupported: process.platform === 'darwin' && process.arch === 'arm64',
    swiftAvailable: false,
    volumes: [],
  };
}

/**
 * Coordinates Apple `Virtualization.framework` isolated macOS VM lifecycle, hot-controlled
 * VirtioFS shared folders, APFS `clonefile` snapshots, and the trusted VM Studio window.
 *
 * Security boundary: 100% human-only surface (NEVER wired to `BatonPassIpcServer` or MCP).
 */
export class VmManager {
  private readonly binaries: VmBinaryPaths;
  private readonly folderStore: FolderGrantStore;
  private readonly timeMachine: ApfsFolderTimeMachine;
  private readonly processTree: ProcessTreeStore;
  private readonly workspaceCoordinator: WorkspaceCoordinator;
  private readonly vmDiskSnapshots: VmDiskSnapshotManager;
  private readonly folderRadar: SharedFolderChangeRadar;
  private readonly coEditTracker: CoEditMembraneTracker;
  private readonly agentController: VmAgentController;
  private readonly commitCardHost: VmCommitCardHost;
  private readonly batonAskManager: BatonAskManager;
  private readonly batonAskCardHost: BatonAskCardHost;
  private readonly batonRelayStore: BatonRelayStore;
  private readonly humanDecisionStore: HumanDecisionStore;
  private readonly guestCallRouter: VmGuestCallRouter;
  private readonly collabLandingService: CollabLandingService;
  private readonly collabDeskHost: CollabDeskHost;
  private readonly mountTable: DesiredMountTable;
  private readonly explorationSlots: ExplorationSlotManager;
  private readonly multiNodeMerge: MultiNodeMergeOrchestrator;
  private readonly stewardHost: StewardHostService;
  private folderGrantGeneration = 1;
  private mountSyncTail: Promise<void> = Promise.resolve();
  private activeMultiMergePlan: Omit<MultiNodeMergePlan, 'privateStagingDir'> | null = null;
  private activeMergeStagingSlot: AgentMergeStagingSlotPublicView | null = null;
  private cachedWorkspaceFiles: WorkspaceFileShortEntry[] = [];
  private cachedWorkspaceFilesAt = 0;
  private readonly onSummaryChange?: (summary: VmSummaryForTray) => void;
  private readonly onDisplaySnapshotChange?: (snapshot: GlassVmDisplaySnapshot) => void;
  private readonly onRequestActivateMacosSurface?: () => void;
  private readonly onRequestRestoreHostFocus?: () => void;
  private readonly isTrustedGlassSender?: (senderId: number, senderFrame: unknown) => boolean;

  private studioWindow: BrowserWindow | null = null;
  private timelineWindow: BrowserWindow | null = null;
  private ipcInstalled = false;

  private profile: VmHostProfile | null = null;
  private restoreImage: VmRestoreImageInfo | null = null;
  private plan: VmAutoPlan | null = null;
  private selectedConfig: VmSelectedConfig | null = null;
  private userCustomizedConfig = false;
  private storageDir: string = DEFAULT_VM_STORAGE_ROOT;
  /** Set ONLY when user explicitly selects a storage directory in Studio; null lets computeVmAutoPlan auto-route to external APFS SSD when internal disk is low (#111 #1). */
  private userSelectedStorageDir: string | null = null;

  private state: VmLifecycleState = 'not_installed';
  private windowMode: VmWindowMode = 'full';
  private vmDocked = true;
  private vmProcessTreeOpen = false;
  private vmHumanTakeover = false;
  private vmHoverBrake = false;
  private vmSpatialTool: VmSpatialToolKind = 'none';
  private vmHandoffNotice: string | null = null;
  private vmHandoffNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private vmTakeoverOpBusy = false;
  private rwBaselineInFlight = false;
  private lastHostDockCtx: GlassDockViewportEvent | null = null;
  private dockSyncInFlight = false;
  private pendingDockPayload: VmDockFramePayload | null = null;
  private lastSentDockKey: string | null = null;
  private overlaySyncInFlight = false;
  private pendingOverlayPayload: VmAgentOverlayPayload | null = null;
  private spatialSyncInFlight = false;
  private pendingSpatialPayload: VmSpatialOverlayPayload | null = null;
  private membraneHudSyncInFlight = false;
  private pendingMembraneHudPayload: {
    active?: boolean;
    badge?: string;
    flashDrop?: string;
  } | null = null;
  private membraneInboxMounted = false;
  private progress: VmProgressInfo | null = null;
  private errorMessage: string | null = null;

  private installProc: ChildProcess | null = null;
  private installCancelled = false;
  private lastPickedIpswPath: string | null = null;

  private vmProc: ChildProcess | null = null;
  private vmControlSockDir: string | null = null;
  private vmControlSockPath: string | null = null;
  private vmControlToken: string | null = null;
  private rpcSeq = 1;
  private vmSnapshotBusy = false;
  private folderHandoffBusy = false;
  private baselineCheckpointRecordedForBoot = false;
  private autoFileCheckpointTimer: ReturnType<typeof setTimeout> | null = null;
  private autoFileCheckpointFirstDirtyAt = 0;
  private suppressRescanTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressAutoFileCheckpointUntil = 0;
  private lastRadarRefreshAt = 0;
  private readonly lastRawFsEventAtByGrant = new Map<string, number>();
  private readonly lastCheckpointSnapshotByGrant = new Map<string, string>();
  private rewindBusy = false;
  private desiredRecordingEnabled = false;
  /** Host-local visual card thumbnail toggle (M0-1: default OFF on both fresh install & upgrade; decoupled from passive recordingEnabled, 0 MCP/JSONL exposure). */
  private treeThumbnailsEnabled = false;
  /** Monotonic generation incremented on every thumbnail toggle or VM boot/restart to reject in-flight stale frames (M0-1). */
  private thumbnailToggleGeneration = 0;
  /** M0-2: Explicit error state when persisting human edit/ask decision failed (NEVER silently swallowed). */
  private handoffRecordWriteFailed: { message: string; at: number } | null = null;
  /** Stage 6B virtual audio & controllable microphone preferences (speaker default ON, mic default OFF). */
  private audioOutputEnabled = true;
  private microphoneEnabled = false;
  private micPermission: VmMicPermissionStatus = 'not_determined';
  private trajectoryPollTimer: ReturnType<typeof setInterval> | null = null;
  private trajectoryPollInFlight = false;
  private guestTrajectoryRpcUnsupported = false;
  private lastDiskExpandInfo: VmLastDiskExpandInfo | null = null;
  private shuttingDown = false;

  constructor(opts: VmManagerOptions = {}) {
    this.binaries = resolveVmBinaryPaths({
      workspaceRoot: opts.workspaceRoot,
      moduleDir: __dirname,
    });
    this.onSummaryChange = opts.onSummaryChange;
    this.onDisplaySnapshotChange = opts.onDisplaySnapshotChange;
    this.onRequestActivateMacosSurface = opts.onRequestActivateMacosSurface;
    this.onRequestRestoreHostFocus = opts.onRequestRestoreHostFocus;
    this.isTrustedGlassSender = opts.isTrustedGlassSender;
    this.folderStore = new FolderGrantStore();
    this.timeMachine = new ApfsFolderTimeMachine({
      cloneBinaryPath: this.binaries.cloneBin,
    });
    this.processTree = new ProcessTreeStore();
    this.vmDiskSnapshots = new VmDiskSnapshotManager({
      cloneBinaryPath: this.binaries.cloneBin,
    });
    this.coEditTracker = new CoEditMembraneTracker({
      ignoredMountNames: [MEMBRANE_INBOX_MOUNT_NAME],
      onChange: (state) => {
        if (this.shuttingDown) return;
        this.agentController.updateCoEditState(state);
        const summary = this.agentController.getMembraneSummary();
        this.enqueueMembraneHud({
          active: summary.activeLockCount > 0,
          badge: summary.coEditBadge ?? '',
        });
        this.emitStateUpdate();
      },
    });
    this.folderRadar = new SharedFolderChangeRadar({
      onChange: () => {
        if (this.shuttingDown) return;
        this.emitStateUpdate();
        void this.syncHudInfoToRunningVm();
      },
      onRawFsEvent: (ev) => {
        if (this.shuttingDown) return;
        if (isSystemInboxGrantPath(ev.grant.hostPath, this.getMembraneInboxDir())) {
          return;
        }
        this.lastRawFsEventAtByGrant.set(ev.grant.id, Date.now());
        this.coEditTracker.handleFsEvent({
          mountName: ev.grant.mountName,
          hostRootDir: ev.grant.hostPath,
          relativePath: ev.relativePath,
          eventType: ev.eventType,
          ...(ev.snapshotPath ? { snapshotPath: ev.snapshotPath } : {}),
        });
        if (!isNoisyAutoCheckpointPath(ev.relativePath)) {
          this.invalidateWorkspaceFilesCache();
          this.collabLandingService?.recordBackgroundSharedFolderChange({
            mountName: ev.grant.mountName,
            relativePath: ev.relativePath,
            eventType: ev.eventType,
          });
        }
        // Content-dirty file-change-driven timeline checkpoint (works for MCP, terminal, and black-box Skydive GUI edits)
        if (
          !isNoisyAutoCheckpointPath(ev.relativePath) &&
          this.state === 'running' &&
          !this.vmHumanTakeover &&
          !this.rewindBusy
        ) {
          if (Date.now() < this.suppressAutoFileCheckpointUntil) {
            this.schedulePostSuppressionRescan();
          } else {
            this.scheduleAutoFileCheckpoint(AUTO_FILE_CHECKPOINT_DEBOUNCE_MS);
          }
        }
      },
    });
    this.agentController = new VmAgentController({
      principalId: opts.principalId ?? 'agent-default',
      getVmState: () => this.state,
      getEnabledFolders: () => this.folderStore.list().filter((g) => g.enabled),
      getFolderChanges: () => this.folderRadar.getChanges(),
      callGuest: (method, params, timeoutMs) =>
        this.sendVmRpc(
          'vm.guest_rpc',
          { method, params, timeoutMs },
          Math.max(5_000, timeoutMs + 5_000),
        ),
      onHoldCreated: (tx, nonce) => {
        this.commitCardHost.enqueueHold(tx, nonce);
      },
      onHoldResolved: (tx) => {
        this.commitCardHost.handleTransactionResolved(tx);
      },
      onCancelPendingHolds: () => {
        this.commitCardHost.clearAll();
      },
      onOverlayEvent: (payload) => {
        this.enqueueAgentOverlay(payload);
      },
      onSpatialStateChange: (payload) => {
        this.enqueueSpatialState(payload);
      },
      onAgentExecStateChange: (active) => {
        this.coEditTracker.setAgentExecActive(active);
      },
      onAckCoEditDiffs: (ids) => {
        this.coEditTracker.ackDiffs(ids);
      },
      onAgentMilestone: () => {
        if (this.shuttingDown || this.state !== 'running' || this.vmHumanTakeover || this.rewindBusy) {
          return;
        }
        // Only creates a timeline checkpoint if RW shared folders actually changed on disk (zero no-op read-only snapshots)
        this.scheduleAutoFileCheckpoint(AGENT_EXEC_DIRTY_CHECK_DELAY_MS);
      },
      onStateChange: () => {
        if (!this.shuttingDown) {
          this.emitStateUpdate();
        }
      },
    });
    this.commitCardHost = new VmCommitCardHost({
      approvalManager: this.agentController.approvalManager,
      onRequestRestoreHostFocus: () => {
        this.onRequestRestoreHostFocus?.();
      },
      onTakeoverFromHold: () => {
        void this.takeoverVm();
      },
    });
    this.batonAskManager = new BatonAskManager({
      onChanged: () => {
        if (this.shuttingDown) return;
        this.batonAskCardHost.syncFromManager();
        this.emitStateUpdate();
      },
    });
    this.humanDecisionStore = new HumanDecisionStore();
    this.batonAskCardHost = new BatonAskCardHost({
      askManager: this.batonAskManager,
      getCurrentContextAnchor: () => this.getCurrentContextAnchor(),
      getBranchLabel: (branchId) => this.processTree.getBranch(branchId)?.label,
      onAskAnswered: ({ ask, response }) => {
        if (response.status !== 'answered') return;
        const answerValue =
          response.selectedOptionLabel || response.customText || response.selectedOptionId;
        if (!answerValue) return;
        const targetBranchId =
          ask.originContext?.branchId ?? this.processTree.getPositions().liveBranchId;
        try {
          this.humanDecisionStore.recordDecision({
            source: 'human_ask',
            provenance: 'human_verified',
            summary: `${sanitizeOverlayText(ask.question, 160)} → ${sanitizeOverlayText(answerValue, 160)}`,
            value: answerValue,
            branchId: targetBranchId,
            anchorNodeId: ask.originContext?.anchorNodeId ?? null,
            workspaceRevision: ask.originContext?.workspaceRevision,
            scope: 'this_branch',
            status: 'confirmed',
            evidence: `askId=${ask.askId}`,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error('[batonpass:vm] failed to persist human_ask decision:', msg);
          const warning = `⚠️ 这次修改未写入交接记录（人类回答未能持久落盘：${msg}）`;
          this.handoffRecordWriteFailed = { message: warning, at: Date.now() };
          this.setVmHandoffNotice(warning, 15_000);
          this.emitStateUpdate();
        }
      },
      onRequestRestoreHostFocus: () => {
        this.onRequestRestoreHostFocus?.();
      },
      onTakeoverFromAsk: () => {
        void this.ensureHumanTakeoverFromAsk();
      },
    });
    this.batonRelayStore = new BatonRelayStore();
    this.mountTable = new DesiredMountTable({
      initialGrantGeneration: this.folderGrantGeneration,
    });
    this.mountTable.addProtectedRoot(
      path.join(os.homedir(), 'Library', 'Application Support', 'BatonPassSlots'),
    );
    this.explorationSlots = new ExplorationSlotManager({
      mountTable: this.mountTable,
      timeMachine: this.timeMachine,
      resolveGrant: (id) => this.folderStore.get(id),
      getGrantGeneration: () => this.folderGrantGeneration,
      cloneBinaryPath: this.binaries.cloneBin,
    });
    this.syncMountTableFromGrants();
    this.collabLandingService = new CollabLandingService({
      folderStore: this.folderStore,
      humanDecisionStore: this.humanDecisionStore,
      processTree: this.processTree,
      relayStore: this.batonRelayStore,
      timeMachine: this.timeMachine,
      mountTable: this.mountTable,
      getGrantGeneration: () => this.folderGrantGeneration,
      getWorkspaceRevision: () => this.agentController.getTimelineState().workspaceRevision ?? 0,
      openPathFn: async (filePath) => await this.collabDeskHost.openHostFile(filePath),
      pickFileFn: async (pickerOpts) => await this.collabDeskHost.pickWorkbookFile(pickerOpts),
      onStateChanged: (st) => {
        if (!this.shuttingDown) {
          this.collabDeskHost?.pushState(st);
        }
      },
      onProcessTreeChanged: () => {
        this.invalidateWorkspaceFilesCache();
        if (!this.shuttingDown) {
          this.emitStateUpdate();
        }
      },
    });
    this.collabDeskHost = new CollabDeskHost({
      service: this.collabLandingService,
    });
    this.multiNodeMerge = new MultiNodeMergeOrchestrator({
      processTree: this.processTree,
      timeMachine: this.timeMachine,
      mountTable: this.mountTable,
      operationLog: this.collabLandingService.operationLog,
      humanDecisions: this.humanDecisionStore,
      resolveGrant: (id) => this.folderStore.get(id),
      resolveExtraSnapshotDir: (_grantId, snapshotId, node) =>
        this.explorationSlots.findSealedCheckpointDir(snapshotId, node?.slotId),
      verifyGrantValid: (grantId, expectedGrantGeneration) => {
        if (
          expectedGrantGeneration !== undefined &&
          this.folderGrantGeneration !== expectedGrantGeneration
        ) {
          return { valid: false, reason: '共享目录授权代次已变化，旧批准失效' };
        }
        const g = this.folderStore.get(grantId);
        if (!g || !g.enabled) {
          return { valid: false, reason: '共享目录授权已撤销或已停用' };
        }
        if (g.mode !== 'rw') {
          return { valid: false, reason: `目录「${g.mountName}」已降级为只读（RO）` };
        }
        return { valid: true };
      },
    });
    this.stewardHost = new StewardHostService({
      safeStorage,
      multiNodeMerge: this.multiNodeMerge,
      explorationSlots: this.explorationSlots,
      humanDecisionStore: this.humanDecisionStore,
      resolveGrant: (id) => this.folderStore.get(id),
      getGrantGeneration: () => this.folderGrantGeneration,
      getVmState: () => this.state,
      getFloorSnapshot: () => this.agentController.getFloorSnapshot(),
      isRecoveryRequired: () => this.workspaceCoordinator.isRecoveryRequired(),
      syncFoldersToRunningVm: () => this.syncFoldersToRunningVm({ skipGrantResync: true }),
      waitForGuestMountVisible: (mountName) => this.waitForGuestMountVisible(mountName),
      legacyExplorationEnabled: this.explorationSlots.getPolicy().enabled,
      onStateChanged: () => {
        if (!this.shuttingDown) {
          this.emitStateUpdate();
        }
      },
    });
    this.refreshActiveMultiMergeState();
    this.guestCallRouter = new VmGuestCallRouter({
      agentController: this.agentController,
      askManager: this.batonAskManager,
      relayStore: this.batonRelayStore,
      humanDecisionStore: this.humanDecisionStore,
      getVmState: () => this.state,
      getProcessTreeSnapshot: () => this.buildSanitizedProcessTree(false),
      isRecoveryRequired: () => this.workspaceCoordinator.isRecoveryRequired(),
      onRequestTakeover: async () => {
        await this.ensureHumanTakeoverFromAsk();
      },
      captureMilestone: async ({ label, note, agent }) => {
        const res = await this.workspaceCoordinator.runExclusive(async () => {
          return await this.executeCaptureTimelineCheckpoint('agent_milestone', label, {
            ...(note ? { note } : {}),
            ...(agent ? { agent } : {}),
          });
        });
        const node =
          res.treeNode ??
          this.processTree
            .toSanitizedState({
              steps: [],
              workspaceGeneration: 1,
              controlOwner: this.agentController.getFloorSnapshot().state,
            })
            .nodes.find((n) => n.checkpointId === res.checkpoint.checkpointId);
        return {
          nodeId: node?.nodeId ?? res.checkpoint.checkpointId,
          branchId: node?.branchId ?? this.processTree.getPositions().liveBranchId,
          kind: node?.kind ?? (res.checkpoint.sharedFolderSnapshots.length > 0 ? 'sealed' : 'partial'),
          label: node?.label ?? res.checkpoint.label,
          ...(node?.note ? { note: node.note } : {}),
          seq: node?.seq ?? res.checkpoint.seq,
          timestamp: node?.timestamp ?? res.checkpoint.timestamp,
          changedFileCount: node?.changedFileCount ?? res.checkpoint.changedFileCount,
          ...(node?.agent ? { agent: { ...node.agent } } : {}),
        };
      },
      explorationHandlers: {
        forkExplore: async (input) => {
          const created = await this.createExplorationSlotFlow({
            ...(input.baseNodeId ? { baseNodeId: input.baseNodeId } : {}),
            premise: input.premise,
            ...(input.label ? { label: input.label } : {}),
            ...(input.sourceGrantId ? { sourceGrantId: input.sourceGrantId } : {}),
            ...(input.sourceMountName ? { sourceMountName: input.sourceMountName } : {}),
            ...(input.taskId ? { taskId: input.taskId } : {}),
            ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
            ...(input.agent ? { assignedHarness: input.agent } : {}),
            initiatedBy: 'agent',
          });
          return {
            slot: created.slot,
            branchId: created.branch.branchId,
            policy: this.explorationSlots.getPolicy(),
          };
        },
        listSlots: async (filter) => {
          try {
            this.explorationSlots.expireStaleSlots();
          } catch {}
          const slots = this.explorationSlots.listSlots({
            ...(filter?.status && filter.status !== 'all' ? { status: filter.status } : {}),
            ...(filter?.branchId ? { branchId: filter.branchId } : {}),
            ...(filter?.includeReleased === true ? { includeInactive: true } : {}),
          });
          return {
            slots,
            policy: this.explorationSlots.getPolicy(),
          };
        },
        compareNodes: async (input) => {
          return await this.compareExplorationNodesForGuest(input);
        },
        proposeMerge: async (input) => {
          return await this.handleGuestProposeMerge(input);
        },
        getMergeStatus: async (input) => {
          const plan = input.mergeId
            ? this.multiNodeMerge.getPlan(input.mergeId)
            : this.activeMultiMergePlan;
          const activePlans = this.multiNodeMerge.listPlans();
          return {
            plan: plan ? sanitizeMultiNodeMergePlanForPublic(plan) : null,
            activePlans: activePlans.map((p) => sanitizeMultiNodeMergePlanForPublic(p)),
          };
        },
        releaseSlot: async (input) => {
          const released = await this.releaseExplorationSlotFlow({
            slotId: input.slotId,
            ...(input.slotLeaseId ? { slotLeaseId: input.slotLeaseId } : {}),
            ...(input.reason ? { reason: input.reason } : {}),
            ...(input.sealCheckpoint !== undefined
              ? { sealCheckpoint: input.sealCheckpoint }
              : {}),
            ...(input.sealLabel ? { sealLabel: input.sealLabel } : {}),
            ...(input.agent ? { agent: input.agent } : {}),
          });
          return {
            slot: released.slot,
            ...(released.sealedNodeId ? { sealedNodeId: released.sealedNodeId } : {}),
            ...(released.sealError ? { sealError: released.sealError, sealFailed: true } : {}),
          };
        },
      },
      onStateChanged: () => {
        if (!this.shuttingDown) {
          this.emitStateUpdate();
        }
      },
    });
    this.workspaceCoordinator = new WorkspaceCoordinator({
      timeMachine: this.timeMachine,
      resolveGrant: (id) => this.folderStore.get(id),
      getProtectedSnapshotIds: (id, extra) => this.getProtectedSnapshotIdsForGrant(id, extra),
      onRecoveryStateChanged: (required, journal) => {
        this.agentController.setRecoveryRequired(required, journal?.recoveryReason);
        if (!this.shuttingDown) {
          this.emitStateUpdate();
        }
      },
    });
    if (this.workspaceCoordinator.isRecoveryRequired()) {
      this.agentController.setRecoveryRequired(
        true,
        this.workspaceCoordinator.getLastJournal()?.recoveryReason,
      );
    }
    this.refreshInstalledDiskState();
    this.syncProcessTreeLiveContext();
    this.syncFolderRadar();
  }

  /**
   * Returns a narrow 5-tool MCP capability bridge (`vm.status`/`vm.observe`/`vm.act`/`vm.exec`/`vm.floor.ack_delta`
   * + read-only outbox lookup) for `SeatManager` / `BatonPassIpcServer`.
   * Strictly excludes host paths, folder grants, clipboard, lifecycle install/expand/snapshot, and approve (#181).
   */
  getAgentBridge(): VmAgentBridge {
    return {
      vmStatus: (principalId) => this.agentController.vmStatus(principalId),
      vmObserve: (principalId, params) => this.agentController.vmObserve(principalId, params),
      vmAct: (principalId, params) => this.agentController.vmAct(principalId, params),
      vmExec: (principalId, params) => this.agentController.vmExec(principalId, params),
      vmFloorAckDelta: (principalId, params) =>
        this.agentController.vmFloorAckDelta(principalId, params),
      listVmOutbox: (principalId) => this.agentController.listOutbox(principalId),
      getVmOutbox: (txId, principalId) => this.agentController.getOutbox(txId, principalId),
    };
  }

  installIpcHandlers(): void {
    if (this.ipcInstalled) return;
    this.ipcInstalled = true;

    ipcMain.handle('batonpass:vm:invoke', async (event: IpcMainInvokeEvent, raw: unknown) => {
      const allowed = isVmStudioSenderAllowed({
        senderId: event.sender.id,
        expectedSenderId:
          this.studioWindow && !this.studioWindow.isDestroyed()
            ? this.studioWindow.webContents.id
            : null,
        isMainFrame: Boolean(
          this.studioWindow &&
            !this.studioWindow.isDestroyed() &&
            event.senderFrame === this.studioWindow.webContents.mainFrame,
        ),
        frameUrl: event.senderFrame?.url ?? '',
        trustedOrigin: BATONPASS_UI_ORIGIN,
      });
      if (!allowed) {
        return { ok: false, error: 'Unauthorized VM Studio IPC caller' };
      }

      try {
        return await this.handleStudioInvoke(raw as Record<string, unknown> | null);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    ipcMain.handle('batonpass:timeline:invoke', async (event: IpcMainInvokeEvent, raw: unknown) => {
      const allowedTimeline = isTimelineSenderAllowed({
        senderId: event.sender.id,
        expectedSenderId:
          this.timelineWindow && !this.timelineWindow.isDestroyed()
            ? this.timelineWindow.webContents.id
            : null,
        isMainFrame: Boolean(
          this.timelineWindow &&
            !this.timelineWindow.isDestroyed() &&
            event.senderFrame === this.timelineWindow.webContents.mainFrame,
        ),
        frameUrl: event.senderFrame?.url ?? '',
        trustedOrigin: BATONPASS_UI_ORIGIN,
      });
      const allowedGlass = Boolean(
        this.isTrustedGlassSender?.(event.sender.id, event.senderFrame),
      );
      if (!allowedTimeline && !allowedGlass) {
        return { ok: false, error: 'Unauthorized Timeline IPC caller' };
      }

      try {
        return await this.handleTimelineInvoke(raw as Record<string, unknown> | null);
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined;
        return {
          ok: false,
          ...(code ? { code } : {}),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  getSummaryForTray(): VmSummaryForTray {
    return {
      state: this.state,
      windowMode: this.windowMode,
      folderChangedCount: this.folderRadar.getTotalChangedCount(),
    };
  }

  private syncFolderRadar(): void {
    if (this.shuttingDown) return;
    try {
      this.folderRadar.syncGrants(this.folderStore.list(), this.timeMachine);
    } catch (err) {
      console.error(
        '[batonpass:vm] folder radar sync error:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  private buildSanitizedProcessTree(includeThumbnails = true): ProcessTreeState {
    const timeline = this.agentController.getTimelineState();
    const counts = this.agentController.getTimelineCounts();
    const floor = this.agentController.getFloorSnapshot();
    const workspaceRevision = timeline.workspaceRevision ?? counts.workspaceRevision;
    return this.processTree.toSanitizedState({
      steps: timeline.recentSteps,
      workspaceGeneration: Math.max(1, workspaceRevision + 1),
      controlOwner: floor.state,
      includeThumbnails,
    });
  }

  private getCurrentContextAnchor() {
    const pos = this.processTree.getPositions();
    const timeline = this.agentController.getTimelineState();
    const counts = this.agentController.getTimelineCounts();
    return {
      branchId: pos.liveBranchId,
      anchorNodeId: pos.liveHeadNodeId,
      workspaceRevision: timeline.workspaceRevision ?? counts.workspaceRevision ?? 0,
    };
  }

  private queryHostMicPermission(): VmMicPermissionStatus {
    if (process.platform !== 'darwin') return 'unsupported';
    try {
      const st = systemPreferences.getMediaAccessStatus('microphone');
      if (st === 'granted') return 'authorized';
      if (st === 'denied') return 'denied';
      if (st === 'restricted') return 'restricted';
      if (st === 'not-determined') return 'not_determined';
      return 'unsupported';
    } catch {
      return 'unsupported';
    }
  }

  private resolveEffectiveAudioConfig(disk: ReturnType<typeof inspectVmBundleOnDisk>): {
    audioOutputEnabled: boolean;
    microphoneEnabled: boolean;
    micPermission: VmMicPermissionStatus;
  } {
    const audioOutputEnabled = disk.installed
      ? disk.audioOutputEnabled !== false
      : this.audioOutputEnabled;
    const microphoneEnabled = disk.installed
      ? disk.microphoneEnabled === true
      : this.microphoneEnabled;
    const hostPerm = this.queryHostMicPermission();
    const micPermission: VmMicPermissionStatus =
      hostPerm !== 'unsupported' ? hostPerm : this.micPermission;
    return { audioOutputEnabled, microphoneEnabled, micPermission };
  }

  async setAudioConfig(opts: {
    audioOutputEnabled?: boolean;
    microphoneEnabled?: boolean;
  }): Promise<{
    audioOutputEnabled: boolean;
    microphoneEnabled: boolean;
    micPermission: VmMicPermissionStatus;
    requiresRestart: boolean;
    permissionDenied?: boolean;
  }> {
    const vmDir = this.getVmDir();
    const disk = inspectVmBundleOnDisk(vmDir);
    const current = this.resolveEffectiveAudioConfig(disk);
    const nextAudio =
      typeof opts.audioOutputEnabled === 'boolean'
        ? opts.audioOutputEnabled
        : current.audioOutputEnabled;
    const nextMic =
      typeof opts.microphoneEnabled === 'boolean'
        ? opts.microphoneEnabled
        : current.microphoneEnabled;

    let micPerm = this.queryHostMicPermission();
    if (nextMic && process.platform === 'darwin' && micPerm === 'not_determined') {
      try {
        const granted = await systemPreferences.askForMediaAccess('microphone');
        micPerm = granted ? 'authorized' : this.queryHostMicPermission();
      } catch {
        micPerm = this.queryHostMicPermission();
      }
    }
    this.audioOutputEnabled = nextAudio;
    this.microphoneEnabled = nextMic;
    this.micPermission = micPerm;

    if (disk.installed) {
      updateVmBundleConfigOnDisk(vmDir, {
        audioOutputEnabled: nextAudio,
        microphoneEnabled: nextMic,
      });
    }
    const requiresRestart = this.state === 'running' || this.state === 'paused';
    this.emitStateUpdate();
    return {
      audioOutputEnabled: nextAudio,
      microphoneEnabled: nextMic,
      micPermission: micPerm,
      requiresRestart,
      ...(nextMic && (micPerm === 'denied' || micPerm === 'restricted')
        ? { permissionDenied: true }
        : {}),
    };
  }

  async restartVm(): Promise<VmStudioPayload> {
    if (this.vmProc) {
      const proc = this.vmProc;
      const exitPromise = new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.killed) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          resolve();
        }, 20_000);
        timer.unref?.();
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      await this.stopVm(false);
      await exitPromise;
      if (this.vmProc === proc && proc.exitCode === null) {
        try {
          proc.kill('SIGTERM');
        } catch {}
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          timer.unref?.();
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (this.vmProc === proc) {
        this.vmProc = null;
      }
    }
    return await this.startVm();
  }

  getGlassVmDisplaySnapshot(): GlassVmDisplaySnapshot {
    const disk = inspectVmBundleOnDisk(this.getVmDir());
    const options = buildVmConfigOptions(this.profile, this.plan, this.restoreImage);
    const cfg = this.resolveEffectiveSelectedConfig(disk, options);
    const activeFolderCount = this.folderStore.list().filter((g) => g.enabled).length;
    const guest = this.agentController.getGuestState();
    const floor = this.agentController.getFloorSnapshot();
    const spatial = this.agentController.getSpatialSummary();
    const membrane = this.agentController.getMembraneSummary();
    const timelineCounts = this.agentController.getTimelineCounts();
    const processTree = this.buildSanitizedProcessTree();
    const ptPositions = processTree.positions;
    const askSummary = this.batonAskManager.getPendingSummary();
    const pendingAskCount = (askSummary.active ? 1 : 0) + askSummary.queuedCount;
    const relaySummary = this.batonRelayStore.getSummary();
    const audioCfg = this.resolveEffectiveAudioConfig(disk);
    const stage7Summary = this.buildStage7UiSummary();
    const baseSnapshot: GlassVmDisplaySnapshot = {
      state: this.state,
      installed: disk.installed,
      hasSavedState: disk.hasSavedState,
      docked: this.vmDocked,
      humanTakeover: this.vmHumanTakeover,
      hoverBrake: this.agentController.isHoverBrakeActive(),
      spatialTool: this.vmSpatialTool,
      spatialFenceCount: spatial.fenceCount,
      spatialDirectiveCount: spatial.directiveCount,
      pendingDirectiveCount: spatial.pendingDirectiveCount,
      membraneDropCount: membrane.pendingDropCount,
      coEditLockCount: membrane.activeLockCount,
      coEditBadge: membrane.coEditBadge,
      timelineStepCount: timelineCounts.stepCount,
      timelineCheckpointCount: timelineCounts.checkpointCount,
      trajectoryRecordingEnabled: timelineCounts.recordingEnabled,
      trajectoryRecordingStatus: timelineCounts.recordingStatus,
      treeThumbnailsEnabled: this.treeThumbnailsEnabled,
      pendingAskCount,
      activeAskSummary: askSummary.active
        ? {
            askId: askSummary.active.askId,
            kind: askSummary.active.kind,
            question: askSummary.active.question,
            ...(askSummary.active.agent
              ? {
                  agentLabel:
                    askSummary.active.agent.label || askSummary.active.agent.harness,
                }
              : {}),
          }
        : null,
      openRelayCount: relaySummary.openCount,
      claimedRelayCount: relaySummary.claimedCount,
      audioOutputEnabled: audioCfg.audioOutputEnabled,
      microphoneEnabled: audioCfg.microphoneEnabled,
      micPermission: audioCfg.micPermission,
      recoveryRequired: timelineCounts.recoveryRequired,
      recoveryReason: timelineCounts.recoveryReason,
      liveAction: this.agentController.getLiveAction(),
      processTreeOpen: this.vmProcessTreeOpen,
      processTree,
      processTreeNodeCount: processTree.nodes.length,
      processTreeBranchCount: processTree.branches.filter((b) => b.status !== 'archived').length,
      hasCandidateDraft: Boolean(
        ptPositions.candidateBranchId && ptPositions.candidateStatus !== 'none',
      ),
      pendingRewind: timelineCounts.pendingRewind
        ? {
            rewindId: timelineCounts.pendingRewind.rewindId,
            targetLabel: timelineCounts.pendingRewind.targetLabel,
            targetSeq: timelineCounts.pendingRewind.targetSeq,
            ...(timelineCounts.pendingRewind.instruction
              ? { instruction: timelineCounts.pendingRewind.instruction }
              : {}),
          }
        : null,
      vmHostPid: this.vmProc?.pid ?? null,
      floorState: floor.state,
      floorEpoch: floor.epoch,
      hasActiveHold: this.agentController.hasActiveHold(),
      guestConnected: guest.connected,
      guestPermissions: guest.permissions,
      guestToolsReady: this.binaries.guestToolsExists,
      agentActionText: this.agentController.getAgentActionText(),
      handoffNotice: this.vmHandoffNotice,
      handoffRecordWriteFailed: Boolean(this.handoffRecordWriteFailed),
      handoffRecordError: this.handoffRecordWriteFailed?.message ?? null,
      activeFolderCount,
      folderChangedCount: this.folderRadar.getTotalChangedCount(),
      ...(disk.macosVersion ? { macosVersion: disk.macosVersion } : {}),
      cpuCount: cfg.cpuCount,
      memoryBytes: cfg.memoryBytes,
      progress: this.progress
        ? {
            phase: this.progress.phase,
            fraction: this.progress.fraction,
            message: this.progress.message,
          }
        : null,
      errorMessage: this.errorMessage,
    };
    return Object.assign(baseSnapshot, stage7Summary);
  }

  private setVmHandoffNotice(msg: string | null, autoClearMs = 9_000): void {
    if (this.vmHandoffNoticeTimer) {
      clearTimeout(this.vmHandoffNoticeTimer);
      this.vmHandoffNoticeTimer = null;
    }
    this.vmHandoffNotice = msg;
    if (msg && autoClearMs > 0) {
      this.vmHandoffNoticeTimer = setTimeout(() => {
        this.vmHandoffNoticeTimer = null;
        if (this.vmHandoffNotice === msg) {
          this.vmHandoffNotice = null;
          this.emitStateUpdate();
        }
      }, autoClearMs);
      this.vmHandoffNoticeTimer.unref?.();
    }
  }

  private async setVmHumanControlRpc(active: boolean): Promise<void> {
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }
    try {
      await this.sendVmRpc('vm.set_human_control', { active }, 3_000);
    } catch {
      // Older batonpass-vmhost builds without vm.set_human_control fail gracefully
    }
  }

  private syncProcessTreeLiveContext(): void {
    try {
      const floor = this.agentController.getFloorSnapshot();
      const workspaceGeneration = Math.max(1, this.agentController.getWorkspaceRevision() + 1);
      this.processTree.setLiveExecutionContext({
        controlOwner: floor.state,
        workspaceGeneration,
      });
    } catch {}
  }

  private emitStateUpdate(): void {
    this.syncProcessTreeLiveContext();
    const payload = this.buildStudioPayload();
    if (this.studioWindow && !this.studioWindow.isDestroyed()) {
      try {
        this.studioWindow.webContents.send('batonpass:vm:state', payload);
      } catch {}
    }
    if (this.timelineWindow && !this.timelineWindow.isDestroyed()) {
      try {
        this.timelineWindow.webContents.send(
          'batonpass:timeline:state',
          this.buildTimelineWindowPayload(),
        );
      } catch {}
    }
    try {
      this.collabDeskHost?.pushState();
    } catch {}
    try {
      this.onSummaryChange?.(this.getSummaryForTray());
    } catch {}
    try {
      this.onDisplaySnapshotChange?.(this.getGlassVmDisplaySnapshot());
    } catch {}
  }

  private getVmDir(): string {
    return path.join(this.storageDir, DEFAULT_VM_ID);
  }

  /**
   * Dedicated private host directory for Permeable File Membrane CoW drops.
   * Kept strictly outside `~/Library/Application Support/BatonPass` so Swift `HostFolderPolicy`
   * keeps VM disks/config 100% sealed while remaining on the same Macintosh HD APFS volume for `<2ms` `clonefile(2)`.
   */
  private getMembraneInboxDir(): string {
    return resolveMembraneInboxDir(DEFAULT_VM_ID);
  }

  private ensureMembraneInboxDirSafe(): string | null {
    try {
      return ensureMembraneInboxDir(this.getMembraneInboxDir());
    } catch (err) {
      console.error(
        '[batonpass:vm] ensureMembraneInboxDir failed:',
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  }

  private refreshInstalledDiskState(): void {
    if (
      this.state === 'downloading' ||
      this.state === 'installing' ||
      this.state === 'starting' ||
      this.state === 'running' ||
      this.state === 'paused' ||
      this.state === 'suspending'
    ) {
      return;
    }
    const info = inspectVmBundleOnDisk(this.getVmDir());
    if (info.installed) {
      this.state = info.hasSavedState ? 'suspended' : 'stopped';
    } else {
      this.state = 'not_installed';
    }
  }

  private resolveEffectiveSelectedConfig(
    disk: ReturnType<typeof inspectVmBundleOnDisk>,
    options: VmConfigOptionsPayload,
  ): VmSelectedConfig {
    const GIB = 1024 ** 3;
    const balanced = options.presets.find((p) => p.id === 'balanced') ?? options.presets[0]!;
    if (disk.installed) {
      const cpuCount = disk.cpuCount ?? balanced.cpuCount;
      const memoryBytes = disk.memoryBytes ?? balanced.memoryBytes;
      const memoryGb = Math.max(4, Math.round(memoryBytes / GIB));
      const diskSizeBytes = disk.diskProvisionedBytes || balanced.diskSizeBytes;
      const diskGb = Math.max(MIN_DISK_GB, Math.round(diskSizeBytes / GIB));
      // When installed (disk locked), match preset by CPU & RAM so preset pills highlight accurately
      const matchedByCpuMem = options.presets.find(
        (p) => p.cpuCount === cpuCount && p.memoryGb === memoryGb,
      );
      return {
        preset: matchedByCpuMem?.id ?? 'custom',
        cpuCount,
        memoryGb,
        memoryBytes,
        diskGb,
        diskSizeBytes,
      };
    }

    if (this.selectedConfig && this.userCustomizedConfig) {
      const clamped = validateVmCustomConfig(
        {
          ...(this.selectedConfig.preset !== 'custom'
            ? { preset: this.selectedConfig.preset }
            : {
                cpuCount: this.selectedConfig.cpuCount,
                memoryGb: this.selectedConfig.memoryGb,
                diskGb: this.selectedConfig.diskGb,
              }),
        },
        this.profile,
        this.restoreImage,
        this.plan,
      );
      this.selectedConfig = clamped;
      return clamped;
    }

    const initial: VmSelectedConfig = {
      preset: 'balanced',
      cpuCount: balanced.cpuCount,
      memoryGb: balanced.memoryGb,
      memoryBytes: balanced.memoryBytes,
      diskGb: balanced.diskGb,
      diskSizeBytes: balanced.diskSizeBytes,
    };
    this.selectedConfig = initial;
    return initial;
  }

  buildStudioPayload(): VmStudioPayload {
    const vmDir = this.getVmDir();
    const disk = inspectVmBundleOnDisk(vmDir);
    const plan = this.plan;
    const configOptions = buildVmConfigOptions(this.profile, plan, this.restoreImage);
    const selectedConfig = this.resolveEffectiveSelectedConfig(disk, configOptions);
    const configEditMode = computeVmConfigEditMode(this.state, disk.installed, disk.hasSavedState);
    const cpuCount = selectedConfig.cpuCount;
    const memoryBytes = selectedConfig.memoryBytes;
    const folders = this.folderStore.list();

    const audioCfg = this.resolveEffectiveAudioConfig(disk);

    const vm: VmStatusSnapshot = {
      state: this.state,
      vmId: DEFAULT_VM_ID,
      name: DEFAULT_VM_NAME,
      storageDir: this.storageDir,
      vmDir,
      diskUsedBytes: disk.diskUsedBytes,
      diskProvisionedBytes: disk.diskProvisionedBytes || selectedConfig.diskSizeBytes,
      hasSavedState: disk.hasSavedState,
      cpuCount,
      memoryBytes,
      ...(disk.macosVersion ? { macosVersion: disk.macosVersion } : {}),
      windowMode: this.windowMode,
      audioOutputEnabled: audioCfg.audioOutputEnabled,
      microphoneEnabled: audioCfg.microphoneEnabled,
      micPermission: audioCfg.micPermission,
      progress: this.progress,
      folders,
      errorMessage: this.errorMessage,
    };

    const rawAvailability = computeVmActionAvailability({
      state: this.state,
      hasSavedState: disk.hasSavedState,
      vmHostBinaryReady: this.binaries.vmHostExists,
      virtualizationSupported: Boolean(this.profile?.virtualizationSupported ?? false),
      hasInstalledImage: disk.installed,
      currentDiskGb: selectedConfig.diskGb,
      needsRecoveryRelocation: disk.needsRecoveryRelocation,
    });
    const availability: VmActionAvailability = this.vmSnapshotBusy
      ? {
          ...rawAvailability,
          canInstall: false,
          canStart: false,
          canSnapshotVm: false,
          canExpandDisk: false,
          canRelocateRecovery: false,
        }
      : rawAvailability;

    let vmSnapshots: VmDiskSnapshotMeta[] = [];
    if (disk.installed) {
      try {
        vmSnapshots = this.vmDiskSnapshots.listVmSnapshots(vmDir);
      } catch {
        vmSnapshots = [];
      }
    }
    const folderChanges = this.folderRadar.getChanges();
    const totalChangedCount = this.folderRadar.getTotalChangedCount();
    const diskExpandOptions = disk.installed ? computeDiskExpandOptions(selectedConfig.diskGb) : [];

    return {
      vm,
      vmInstalled: disk.installed,
      profile: this.profile,
      restoreImage: this.restoreImage,
      plan,
      configOptions,
      selectedConfig,
      configEditMode,
      diskWarning: getVmDiskWarning(selectedConfig.diskGb),
      diskExpandOptions,
      needsRecoveryRelocation: disk.needsRecoveryRelocation,
      trailingFreeBytes: disk.trailingFreeBytes,
      lastDiskExpandInfo: this.lastDiskExpandInfo,
      vmSnapshots,
      folderChanges,
      totalChangedCount,
      availability,
      vmHostBinaryReady: this.binaries.vmHostExists,
      cloneBinaryReady: this.binaries.cloneExists,
      guestAgent: {
        ...this.agentController.getGuestState(),
        toolsDirReady: this.binaries.guestToolsExists,
        floorState: this.agentController.getFloorSnapshot().state,
        hasActiveHold: this.agentController.hasActiveHold(),
      },
    };
  }

  /** Opens or focuses the human-only trusted VM Studio window strictly above floating Glass/Mini-HUD (`modal-panel`, #123 #1). Never triggers IPSW download automatically. */
  async openStudioWindow(opts?: {
    autoOpenHandoff?: boolean;
    showGuestAgentGuide?: boolean;
  }): Promise<void> {
    this.installIpcHandlers();

    if (this.studioWindow && !this.studioWindow.isDestroyed()) {
      if (this.studioWindow.isMinimized()) this.studioWindow.restore();
      this.studioWindow.setAlwaysOnTop(true, 'modal-panel');
      this.studioWindow.show();
      this.studioWindow.focus();
      this.studioWindow.moveTop();
      this.emitStateUpdate();
      if (opts?.autoOpenHandoff) {
        try {
          this.studioWindow.webContents.send('batonpass:vm:command', { command: 'open_handoff' });
        } catch {}
      }
      if (opts?.showGuestAgentGuide) {
        try {
          this.studioWindow.webContents.send('batonpass:vm:command', {
            command: 'show_guest_agent_guide',
          });
        } catch {}
      }
      return;
    }

    let winWidth = 900;
    let winHeight = 740;
    let winX: number | undefined;
    let winY: number | undefined;
    try {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) ?? screen.getPrimaryDisplay();
      const wa = display.workArea;
      winWidth = Math.min(900, Math.max(740, wa.width - 40));
      winHeight = Math.min(740, Math.max(560, wa.height - 40));
      winX = wa.x + Math.round((wa.width - winWidth) / 2);
      winY = wa.y + Math.round((wa.height - winHeight) / 2);
    } catch {}

    const win = new BrowserWindow({
      width: winWidth,
      height: winHeight,
      ...(winX !== undefined && winY !== undefined ? { x: winX, y: winY } : {}),
      minWidth: 740,
      minHeight: 560,
      title: 'BatonPass · 隔离 macOS 与文件夹授权控制台',
      backgroundColor: '#0b1222',
      show: false,
      webPreferences: {
        preload: preloadPath('vm-studio-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    this.studioWindow = win;
    // Keep VM Studio strictly above floating GlassWindowHost / MiniHudHost (NSModalPanelWindowLevel = 8 > floating = 3)
    win.setAlwaysOnTop(true, 'modal-panel');
    // Defense-in-depth navigation & popup lock on trusted VM Studio window (#111 #2)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (ev, url) => {
      if (!url.startsWith(`${BATONPASS_UI_ORIGIN}/vm-studio.html`)) {
        ev.preventDefault();
      }
    });
    win.webContents.on('will-redirect', (ev, url) => {
      if (!url.startsWith(`${BATONPASS_UI_ORIGIN}/vm-studio.html`)) {
        ev.preventDefault();
      }
    });
    win.on('closed', () => {
      if (this.studioWindow === win) {
        this.studioWindow = null;
      }
    });

    await win.loadURL(`${BATONPASS_UI_ORIGIN}/vm-studio.html`);
    if (!win.isDestroyed()) {
      win.setAlwaysOnTop(true, 'modal-panel');
      win.show();
      win.focus();
      win.moveTop();
    }

    // Run fast local-only preflight on first open (strictly NO IPSW download)
    if (!this.profile) {
      await this.runPreflight(false).catch(() => {});
    }
    this.emitStateUpdate();
    if (opts?.autoOpenHandoff && !win.isDestroyed()) {
      try {
        win.webContents.send('batonpass:vm:command', { command: 'open_handoff' });
      } catch {}
    }
    if (opts?.showGuestAgentGuide && !win.isDestroyed()) {
      try {
        win.webContents.send('batonpass:vm:command', { command: 'show_guest_agent_guide' });
      } catch {}
    }
  }

  /** Runs `batonpass-vmhost preflight` (local hardware/volumes; optionally fetches Apple restore image metadata). */
  async runPreflight(fetchRestoreInfo = false): Promise<VmStudioPayload> {
    if (!this.binaries.vmHostExists) {
      this.profile = buildFallbackHostProfile();
      this.plan = computeVmAutoPlan(this.profile, {
        ...(this.userSelectedStorageDir ? { preferredStorageDir: this.userSelectedStorageDir } : {}),
      });
      this.storageDir = this.plan.storageDir;
      this.refreshInstalledDiskState();
      this.emitStateUpdate();
      return this.buildStudioPayload();
    }

    const args = ['preflight'];
    if (fetchRestoreInfo) args.push('--fetch-restore-info');
    const res = await execFileJson(this.binaries.vmHostBin, args, fetchRestoreInfo ? 25_000 : 12_000);
    // Always ingest hardware profile & recompute plan BEFORE handling fetchRestoreInfo offline errors (#114 #3)
    if (res.profile && typeof res.profile === 'object') {
      this.profile = res.profile as VmHostProfile;
    }
    if (res.restoreImage && typeof res.restoreImage === 'object') {
      this.restoreImage = res.restoreImage as VmRestoreImageInfo;
    }
    if (this.profile) {
      this.plan = computeVmAutoPlan(this.profile, {
        restoreImage: this.restoreImage,
        ...(this.userSelectedStorageDir ? { preferredStorageDir: this.userSelectedStorageDir } : {}),
      });
      this.storageDir = this.plan.storageDir;
    }
    this.refreshInstalledDiskState();
    if (res.ok === false) {
      const msg = typeof res.error === 'string' && res.error.trim()
        ? res.error.trim()
        : 'batonpass-vmhost preflight failed';
      this.errorMessage = msg;
      this.emitStateUpdate();
      throw new Error(msg);
    }
    this.errorMessage = null;
    this.emitStateUpdate();
    return this.buildStudioPayload();
  }

  /** Validates and updates target VM storage directory (internal default or detected mounted volume). */
  setStorageDir(rawDir: string): VmStudioPayload {
    if (this.vmSnapshotBusy) {
      throw new Error('正在执行整机快照/还原操作，请稍候');
    }
    if (this.state === 'downloading' || this.state === 'installing' || this.vmProc) {
      throw new Error('安装或运行期间不可切换存储路径');
    }
    const candidate = path.resolve(rawDir.trim());
    const allowedBases = computeAllowedVmStorageDirs(this.profile?.volumes, DEFAULT_VM_STORAGE_ROOT);
    if (!allowedBases.has(candidate)) {
      throw new Error(`存储路径不在本机默认或已探测的挂载卷列表中：${candidate}`);
    }
    this.userSelectedStorageDir = candidate;
    this.storageDir = candidate;
    this.lastDiskExpandInfo = null;
    if (this.profile) {
      this.plan = computeVmAutoPlan(this.profile, {
        restoreImage: this.restoreImage,
        preferredStorageDir: this.userSelectedStorageDir,
      });
    }
    this.refreshInstalledDiskState();
    this.emitStateUpdate();
    return this.buildStudioPayload();
  }

  /**
   * Updates VM resource config (`preset` or custom `{ cpuCount, memoryGb, diskGb }`, #123 #2).
   * - Before install (`not_installed` / `error`): updates CPU, RAM, and sparse disk size for upcoming `install`.
   * - After install when `stopped`: atomically updates ONLY `cpuCount` & `memoryBytes` in `<vmDir>/vm-config.json`
   *   (disk cap stays locked; takes effect on next start).
   * - While installing / running / paused / suspended: strictly rejected.
   */
  setVmConfig(input: {
    preset?: unknown;
    cpuCount?: unknown;
    memoryGb?: unknown;
    diskGb?: unknown;
  }): VmStudioPayload {
    if (this.vmSnapshotBusy) {
      throw new Error('正在执行整机快照/还原操作，请稍候');
    }
    const vmDir = this.getVmDir();
    const disk = inspectVmBundleOnDisk(vmDir);
    const editMode = computeVmConfigEditMode(this.state, disk.installed, disk.hasSavedState);
    if (editMode === 'locked' || this.installProc || this.vmProc) {
      throw new Error('请先关机后再修改虚拟机 CPU / 内存配置');
    }

    const validated = validateVmCustomConfig(input, this.profile, this.restoreImage, this.plan);
    const options = buildVmConfigOptions(this.profile, this.plan, this.restoreImage);

    if (editMode === 'all') {
      this.selectedConfig = validated;
      this.userCustomizedConfig = true;
      this.emitStateUpdate();
      return this.buildStudioPayload();
    }

    // Installed & stopped: atomically update ONLY cpuCount & memoryBytes in vm-config.json; lock disk size
    const updated = updateVmBundleConfigOnDisk(vmDir, {
      cpuCount: validated.cpuCount,
      memoryBytes: validated.memoryBytes,
    });
    const GIB = 1024 ** 3;
    const lockedDiskBytes = disk.diskProvisionedBytes || updated.diskSizeBytes || validated.diskSizeBytes;
    const lockedDiskGb = Math.max(MIN_DISK_GB, Math.round(lockedDiskBytes / GIB));
    const preferredPreset: VmPresetKey | undefined =
      input.preset === 'eco' || input.preset === 'balanced' || input.preset === 'performance'
        ? input.preset
        : undefined;
    const matchedPreset =
      options.presets.find((p) => p.id === preferredPreset && p.cpuCount === updated.cpuCount && p.memoryGb === validated.memoryGb)?.id ??
      options.presets.find((p) => p.cpuCount === updated.cpuCount && p.memoryGb === validated.memoryGb)?.id ??
      matchVmConfigPreset({ cpuCount: updated.cpuCount, memoryGb: validated.memoryGb, diskGb: lockedDiskGb }, options.presets, preferredPreset);

    this.selectedConfig = {
      preset: matchedPreset,
      cpuCount: updated.cpuCount,
      memoryGb: validated.memoryGb,
      memoryBytes: updated.memoryBytes,
      diskGb: lockedDiskGb,
      diskSizeBytes: lockedDiskBytes,
    };
    this.userCustomizedConfig = true;
    this.emitStateUpdate();
    return this.buildStudioPayload();
  }

  /** Starts user-initiated one-click macOS VM installation (or from local `.ipsw`). */
  async startInstall(localIpswPath?: string): Promise<VmStudioPayload> {
    if (this.vmSnapshotBusy) {
      throw new Error('正在执行整机快照/还原操作，请稍候');
    }
    if (!this.binaries.vmHostExists) {
      throw new Error('未找到 packages/macos-vm/bin/batonpass-vmhost，请先运行 npm run build -w @batonpass/macos-vm');
    }
    if (this.installProc || this.vmProc) {
      throw new Error('已有虚拟机任务正在运行');
    }
    if (!this.profile || !this.plan) {
      await this.runPreflight(false);
    }
    if (!this.profile?.virtualizationSupported || !this.plan) {
      throw new Error('当前宿主机不支持 Apple Virtualization.framework');
    }
    if (inspectVmBundleOnDisk(this.getVmDir()).installed) {
      throw new Error('该目录已存在已安装的隔离 macOS 虚拟机');
    }

    const vmDir = this.getVmDir();
    // Reject symlinked storageDir or vmDir before creating/installing
    for (const checkDir of [this.storageDir, vmDir]) {
      try {
        const st = fs.lstatSync(checkDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Refusing unsafe symlink or non-directory VM path: ${checkDir}`);
        }
      } catch (err) {
        if (!err || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    fs.mkdirSync(vmDir, { recursive: true, mode: 0o700 });

    const options = buildVmConfigOptions(this.profile, this.plan, this.restoreImage);
    const effectiveCfg = this.resolveEffectiveSelectedConfig(inspectVmBundleOnDisk(vmDir), options);
    const clampedCfg = validateVmCustomConfig(
      {
        cpuCount: effectiveCfg.cpuCount,
        memoryGb: effectiveCfg.memoryGb,
        diskGb: effectiveCfg.diskGb,
      },
      this.profile,
      this.restoreImage,
      this.plan,
    );
    const cpu = Math.max(2, Math.round(clampedCfg.cpuCount));
    const memMb = Math.max(4096, Math.round(clampedCfg.memoryBytes / (1024 * 1024)));
    const diskGb = Math.max(MIN_DISK_GB, Math.min(MAX_DISK_GB, Math.round(clampedCfg.diskSizeBytes / (1024 ** 3))));
    const args = [
      'install',
      '--vm-dir',
      vmDir,
      '--cpu',
      String(cpu),
      '--memory-mb',
      String(memMb),
      '--disk-gb',
      String(diskGb),
    ];
    if (localIpswPath) {
      const resolvedIpsw = path.resolve(localIpswPath);
      if (!this.lastPickedIpswPath || resolvedIpsw !== this.lastPickedIpswPath) {
        throw new Error('仅允许使用通过原生系统文件对话框选中的本地 .ipsw 镜像');
      }
      this.lastPickedIpswPath = null;
      const st = fs.lstatSync(resolvedIpsw);
      if (st.isSymbolicLink() || !st.isFile() || !resolvedIpsw.toLowerCase().endsWith('.ipsw')) {
        throw new Error('本地镜像必须是有效的非符号链接 .ipsw 文件');
      }
      args.push('--ipsw', resolvedIpsw);
    }

    this.installCancelled = false;
    this.errorMessage = null;
    this.state = localIpswPath ? 'installing' : 'downloading';
    this.progress = {
      phase: localIpswPath ? 'installing' : 'downloading',
      fraction: 0,
      message: localIpswPath ? '准备使用本地 IPSW 安装…' : '正在连接 Apple 官方镜像服务器…',
    };
    this.emitStateUpdate();

    const child = spawn(this.binaries.vmHostBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.installProc = child;

    let stdoutBuf = '';
    let stderrTail = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const ev = parseVmHostNdjsonLine(line);
        if (!ev) continue;
        if (ev.event === 'progress') {
          this.state = ev.phase;
          this.progress = toVmProgress(ev);
          this.emitStateUpdate();
        } else if (ev.event === 'installed') {
          this.progress = null;
          this.errorMessage = null;
          this.state = 'stopped';
          this.emitStateUpdate();
        } else if (ev.event === 'error') {
          this.errorMessage = ev.message;
          this.state = 'error';
          this.emitStateUpdate();
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
    });

    child.once('exit', (code) => {
      if (this.installProc === child) {
        this.installProc = null;
      }
      this.progress = null;
      if (this.installCancelled) {
        this.errorMessage = null;
        this.refreshInstalledDiskState();
      } else if (code === 0 && inspectVmBundleOnDisk(vmDir).installed) {
        this.errorMessage = null;
        this.state = 'stopped';
      } else if (this.state !== 'error') {
        this.errorMessage = stderrTail.trim() || `安装进程异常退出 (code=${code ?? 'signal'})`;
        this.state = 'error';
      }
      this.emitStateUpdate();
    });

    return this.buildStudioPayload();
  }

  cancelInstall(): VmStudioPayload {
    if (!this.installProc) {
      return this.buildStudioPayload();
    }
    this.installCancelled = true;
    try {
      this.installProc.kill('SIGTERM');
    } catch {}
    return this.buildStudioPayload();
  }

  /** Starts (or restores from `state.vzsave`) the isolated macOS VM via authenticated UDS control channel. */
  async startVm(): Promise<VmStudioPayload> {
    if (this.vmSnapshotBusy) {
      throw new Error('正在执行整机快照/还原操作，请稍候');
    }
    if (!this.binaries.vmHostExists) {
      throw new Error('未找到 packages/macos-vm/bin/batonpass-vmhost');
    }
    if (this.installProc) {
      throw new Error('正在安装镜像，请等待安装完成');
    }
    if (this.vmProc) {
      if (this.vmDocked) {
        await this.redockVmToMainGlass();
      } else {
        await this.sendVmRpc('vm.reveal');
      }
      return this.buildStudioPayload();
    }
    const vmDir = this.getVmDir();
    const disk = inspectVmBundleOnDisk(vmDir);
    if (!disk.installed) {
      throw new Error('尚未安装隔离 macOS，请先点击「一键自动下载并部署隔离 macOS」');
    }
    const audioCfg = this.resolveEffectiveAudioConfig(disk);
    this.audioOutputEnabled = audioCfg.audioOutputEnabled;
    this.microphoneEnabled = audioCfg.microphoneEnabled;
    this.micPermission = audioCfg.micPermission;

    // Keep UDS control path strictly below macOS sockaddr_un.sun_path limit (103 bytes)
    const tmpBase =
      Buffer.byteLength(path.join(os.tmpdir(), 'bp-vmctl-XXXXXX', 'vm.sock'), 'utf8') < 100
        ? os.tmpdir()
        : '/tmp';
    const sockDir = fs.mkdtempSync(path.join(tmpBase, 'bp-vmctl-'));
    fs.chmodSync(sockDir, 0o700);
    const sockPath = path.join(sockDir, 'vm.sock');
    const token = crypto.randomBytes(32).toString('hex');

    this.vmControlSockDir = sockDir;
    this.vmControlSockPath = sockPath;
    this.vmControlToken = token;
    this.vmHumanTakeover = false;
    this.handoffRecordWriteFailed = null;
    this.thumbnailToggleGeneration += 1;
    this.setVmHandoffNotice(null);
    this.lastSentDockKey = null;
    this.pendingDockPayload = null;
    this.errorMessage = null;
    this.state = 'starting';
    this.windowMode = 'full';
    this.emitStateUpdate();

    // Pass BATONPASS_VM_TOKEN strictly via env (NEVER CLI argv!)
    const runArgs = [
      'run',
      '--vm-dir',
      vmDir,
      '--control-sock',
      sockPath,
      audioCfg.audioOutputEnabled ? '--enable-audio' : '--disable-audio',
      audioCfg.microphoneEnabled ? '--enable-mic' : '--disable-mic',
    ];
    // Mount enabled user shares + private RW `BatonPass Inbox` + active exploration/merge slots
    // via unified generation-monotonic DesiredMountTable (#367 Stage 7)
    const safeInboxDir = this.ensureMembraneInboxDirSafe();
    this.syncMountTableFromGrants(safeInboxDir);
    const initialFolders = this.mountTable.toVmHostShares();
    if (initialFolders.length > 0) {
      runArgs.push('--folders-json', JSON.stringify(initialFolders));
    }
    // Mount read-only `BatonPass Tools` VirtioFS share when verified non-symlink guest-tools dir exists (#181)
    try {
      const toolsSt = fs.lstatSync(this.binaries.guestToolsDir);
      if (!toolsSt.isSymbolicLink() && toolsSt.isDirectory()) {
        runArgs.push('--tools-dir', this.binaries.guestToolsDir);
      }
    } catch {}
    const child = spawn(this.binaries.vmHostBin, runArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        BATONPASS_VM_TOKEN: token,
      },
    });
    this.vmProc = child;

    let stdoutBuf = '';
    let stderrTail = '';

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const ev = parseVmHostNdjsonLine(line);
        if (!ev) continue;
        if (ev.event === 'vm_ready') {
          this.state = ev.state;
          if (ev.windowMode) this.windowMode = ev.windowMode;
          if (typeof ev.audioOutputEnabled === 'boolean') {
            this.audioOutputEnabled = ev.audioOutputEnabled;
          }
          if (typeof ev.microphoneEnabled === 'boolean') {
            this.microphoneEnabled = ev.microphoneEnabled;
          }
          if (ev.micPermission) {
            this.micPermission = ev.micPermission;
          }
          this.vmHoverBrake = false;
          this.vmSpatialTool = 'none';
          this.membraneInboxMounted = Boolean(safeInboxDir);
          this.errorMessage = null;
          this.baselineCheckpointRecordedForBoot = false;
          this.clearAutoFileCheckpointTimer();
          this.clearSuppressRescanTimer();
          this.suppressAutoFileCheckpointUntil = 0;
          this.lastRadarRefreshAt = 0;
          this.lastRawFsEventAtByGrant.clear();
          this.lastCheckpointSnapshotByGrant.clear();
          this.guestTrajectoryRpcUnsupported = false;
          this.coEditTracker.clear();
          this.agentController.onVmStartedFresh();
          this.desiredRecordingEnabled = false;
          this.thumbnailToggleGeneration += 1;
          this.handoffRecordWriteFailed = null;
          this.agentController.setTrajectoryRecordingStatus('off');
          this.startTrajectoryPollLoop();
          this.emitStateUpdate();
          // Immediately hot-sync all authorized shared folders, HUD badges, and docked viewport frame (#154)
          void this.syncFoldersToRunningVm()
            .then(() => this.syncHudInfoToRunningVm())
            .then(() => {
              if (this.vmDocked && this.lastHostDockCtx) {
                this.lastSentDockKey = null;
                this.syncDockFrameFromHost(this.lastHostDockCtx);
              }
            })
            .catch((err) => {
              console.error(
                '[batonpass:vm] initial vm.set_folders failed:',
                err instanceof Error ? err.message : err,
              );
            });
        } else if (ev.event === 'guest_agent') {
          const wasConnected = this.agentController.getGuestState().connected;
          this.agentController.handleGuestAgentEvent(ev);
          if (!ev.connected && wasConnected) {
            this.guestCallRouter.cancelAll('guest_disconnected');
          }
          if (ev.connected && !wasConnected) {
            this.guestTrajectoryRpcUnsupported = false;
            void this.syncGuestRecordingOnConnect();
            if (!this.baselineCheckpointRecordedForBoot && !this.shuttingDown) {
              this.baselineCheckpointRecordedForBoot = true;
              void this.captureTimelineCheckpoint('baseline', 'VM 启动基线').catch((err) => {
                console.error(
                  '[batonpass:vm] baseline checkpoint failed:',
                  err instanceof Error ? err.message : err,
                );
              });
            }
          }
        } else if (ev.event === 'guest_call') {
          // Stage 6A (#326): Non-blocking async dispatch of whitelisted Guest->Host bp.* reverse RPC
          void this.handleIncomingGuestCall(ev);
        } else if (ev.event === 'guest_cancel') {
          this.guestCallRouter.handleCancel(ev.guestReqId);
        } else if (ev.event === 'ui_action') {
          if (ev.action === 'open_studio') {
            void this.openStudioWindow().catch((err) => {
              console.error(
                '[batonpass:vm] openStudioWindow from VM HUD failed:',
                err instanceof Error ? err.message : err,
              );
            });
          } else if (ev.action === 'redock' || (ev.action === 'expand_from_mini' && this.vmDocked)) {
            void this.redockVmToMainGlass().catch((err) => {
              console.error(
                `[batonpass:vm] ${ev.action} failed:`,
                err instanceof Error ? err.message : err,
              );
            });
          } else if (ev.action === 'expand_from_mini') {
            // Standalone popped-out VM expanded back to its own standalone full window (#159 #2)
            this.windowMode = 'full';
            this.emitStateUpdate();
          } else if (ev.action === 'exit_process_tree') {
            // Clicking the top-right compact live VM card exits inline Process Tree and restores full desktop (#315)
            this.setVmProcessTreeOpen(false);
          } else if (ev.action === 'human_takeover_input') {
            // Direct click/wheel through the glass into VZVirtualMachineView (#199):
            // synchronously revoke Agent lease, cancel pending HOLDs, clear overlay, flip UI to amber ○ YOU!
            this.handleDirectGlassHumanTakeover(ev.trigger ?? 'pointer');
          } else if (ev.action === 'hover_brake') {
            // Hover soft-brake when human pointer enters/leaves VM glass without clicking (#211)
            this.handleHoverBrakeEvent(ev.active);
          } else if (ev.action === 'spatial_directive') {
            // Sketch-to-Steer spatial directive drawn by human on host glass (#225 Wave 2)
            this.vmSpatialTool = 'none';
            void this.agentController
              .addSpatialDirective(ev.rect, ev.instruction)
              .then(() => {
                this.setVmHandoffNotice(
                  '🎯 已发送空间指引给 Agent — Agent 下一步将优先响应你的圈选批注',
                );
                this.emitStateUpdate();
              })
              .catch((err) => {
                console.error(
                  '[batonpass:vm] addSpatialDirective failed:',
                  err instanceof Error ? err.message : err,
                );
              });
          } else if (ev.action === 'spatial_fence_add') {
            // Visual Geofence drawn by human on host glass (#225 Wave 2)
            try {
              this.agentController.addSpatialFence(ev.kind, ev.rect, ev.label);
              this.setVmHandoffNotice(
                ev.kind === 'deny'
                  ? '⛔ 已添加红色禁触围栏（AF_VSOCK 发送前物理阻断）'
                  : '🚧 已添加绿色允许工作区（Agent 指针限定于绿区内）',
              );
              this.emitStateUpdate();
            } catch (err) {
              console.error(
                '[batonpass:vm] addSpatialFence failed:',
                err instanceof Error ? err.message : err,
              );
            }
          } else if (ev.action === 'spatial_clear_spatial') {
            this.vmSpatialTool = 'none';
            this.agentController.clearSpatialState();
            void this.setVmSpatialTool('none');
            this.setVmHandoffNotice('已清除所有电子围栏与空间指引');
            this.emitStateUpdate();
          } else if (ev.action === 'spatial_tool_changed') {
            this.vmSpatialTool = ev.tool;
            this.emitStateUpdate();
          } else if (ev.action === 'membrane_file_drop') {
            // Host-side drag-and-drop APFS CoW sandbox ingest (#237 Wave 3)
            void this.ingestMembraneHostPaths(ev.paths).catch((err) => {
              console.error(
                '[batonpass:vm] membrane_file_drop failed:',
                err instanceof Error ? err.message : err,
              );
            });
          } else if (ev.action === 'membrane_file_dragout') {
            // Human-initiated through-glass file extraction confirmation (#249 Wave 3.5)
            const first = sanitizeOverlayText(ev.fileNames[0] ?? 'file', 64);
            this.setVmHandoffNotice(
              ev.fileNames.length === 1
                ? `📤 已穿玻璃提取「${first}」至宿主机`
                : `📤 已穿玻璃提取「${first}」等 ${ev.fileNames.length} 个文件至宿主机`,
            );
            this.emitStateUpdate();
          }
        } else if (ev.event === 'state') {
          const prevState = this.state;
          this.state = ev.state;
          if (ev.windowMode) this.windowMode = ev.windowMode;
          if (typeof ev.audioOutputEnabled === 'boolean') {
            this.audioOutputEnabled = ev.audioOutputEnabled;
          }
          if (typeof ev.microphoneEnabled === 'boolean') {
            this.microphoneEnabled = ev.microphoneEnabled;
          }
          if (ev.micPermission) {
            this.micPermission = ev.micPermission;
          }
          if (ev.state === 'paused') {
            this.vmHoverBrake = false;
            this.vmSpatialTool = 'none';
            this.agentController.onVmPaused('vm_paused');
          } else if (ev.state === 'running' && prevState === 'paused') {
            // Preserve privacy-blinded Human floor if human froze & resumed without clicking Handoff (#191/#192 #1)
            if (this.vmHumanTakeover) {
              if (this.agentController.getFloorSnapshot().state !== 'Human') {
                this.agentController.beginHumanTakeover();
              }
            } else if (!this.vmTakeoverOpBusy) {
              this.agentController.onVmResumedFromPause();
            }
          } else if (ev.state === 'stopped' || ev.state === 'suspended' || ev.state === 'error') {
            this.vmProcessTreeOpen = false;
            this.vmHoverBrake = false;
            this.vmSpatialTool = 'none';
            this.membraneInboxMounted = false;
            this.clearAutoFileCheckpointTimer();
            this.clearSuppressRescanTimer();
            this.lastCheckpointSnapshotByGrant.clear();
            this.stopTrajectoryPollLoop();
            this.coEditTracker.clear();
            this.guestCallRouter.cancelAll(`vm_${ev.state}`);
            this.agentController.onVmStopped(`vm_${ev.state}`);
          }
          this.emitStateUpdate();
        } else if (ev.event === 'error') {
          this.errorMessage = ev.message;
          this.state = 'error';
          this.vmProcessTreeOpen = false;
          this.vmHoverBrake = false;
          this.vmSpatialTool = 'none';
          this.membraneInboxMounted = false;
          this.clearAutoFileCheckpointTimer();
          this.clearSuppressRescanTimer();
          this.lastCheckpointSnapshotByGrant.clear();
          this.stopTrajectoryPollLoop();
          this.coEditTracker.clear();
          this.guestCallRouter.cancelAll('vm_error');
          this.agentController.onVmStopped('vm_error');
          this.emitStateUpdate();
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
    });

    child.once('exit', (code) => {
      if (this.vmProc === child) {
        this.vmProc = null;
      }
      this.vmHumanTakeover = false;
      this.vmProcessTreeOpen = false;
      this.vmHoverBrake = false;
      this.vmSpatialTool = 'none';
      this.membraneInboxMounted = false;
      this.clearAutoFileCheckpointTimer();
      this.clearSuppressRescanTimer();
      this.lastCheckpointSnapshotByGrant.clear();
      this.setVmHandoffNotice(null);
      this.lastSentDockKey = null;
      this.pendingDockPayload = null;
      this.pendingOverlayPayload = null;
      this.pendingSpatialPayload = null;
      this.pendingMembraneHudPayload = null;
      this.stopTrajectoryPollLoop();
      this.coEditTracker.clear();
      this.guestCallRouter.cancelAll('vm_stopped');
      this.cleanupControlSockDir();
      if (!this.shuttingDown && code !== 0 && code !== null && this.state !== 'error') {
        this.errorMessage = stderrTail.trim() || `batonpass-vmhost 异常退出 (code=${code})`;
        this.state = 'error';
      } else if (this.state !== 'error') {
        const disk = inspectVmBundleOnDisk(vmDir);
        this.state = disk.installed ? (disk.hasSavedState ? 'suspended' : 'stopped') : 'not_installed';
      }
      this.agentController.onVmStopped('vm_exited');
      this.emitStateUpdate();
    });

    return this.buildStudioPayload();
  }

  private cleanupControlSockDir(): void {
    const dir = this.vmControlSockDir;
    this.vmControlSockDir = null;
    this.vmControlSockPath = null;
    this.vmControlToken = null;
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }

  private async sendVmRpc(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    const sockPath = this.vmControlSockPath;
    const token = this.vmControlToken;
    if (!this.vmProc || !sockPath || !token) {
      throw new Error('隔离 macOS 虚拟机当前未运行');
    }

    // Verify control socket is a real 0600 user-owned non-symlink UDS before connecting
    const st = fs.lstatSync(sockPath);
    if (st.isSymbolicLink() || !st.isSocket()) {
      throw new Error(`Refusing non-socket VM control path: ${sockPath}`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error('VM control socket is not owned by current user');
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error('Refusing VM control socket with overly broad permissions');
    }

    const reqId = this.rpcSeq++;
    const line = buildVmRpcRequestLine(reqId, token, method, params);

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      let buf = '';
      const sock = net.createConnection({ path: sockPath });

      const finish = (err: Error | null, result?: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch {}
        if (err) {
          // Redact VM control token if it ever appears in an error message (#111 #3)
          const safeMsg = token ? err.message.split(token).join('[REDACTED]') : err.message;
          reject(new Error(safeMsg));
        } else {
          resolve(result ?? {});
        }
      };

      const timer = setTimeout(() => {
        finish(new Error(`VM control RPC timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      timer.unref?.();

      sock.once('connect', () => {
        sock.write(line, 'utf8');
      });

      const maxResponseBytes = method === 'vm.guest_rpc' ? 16 * 1024 * 1024 : 256 * 1024;
      sock.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.length > maxResponseBytes) {
          finish(new Error(`Oversized JSON response from VM host for ${method}`));
          return;
        }
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const rawResp = buf.slice(0, nl).trim();
        const parsed = parseVmRpcResponseLine(rawResp, reqId, method);
        if (!parsed.ok) {
          finish(new Error(parsed.error));
        } else {
          finish(null, parsed.result);
        }
      });

      sock.once('error', (err) => {
        finish(err);
      });

      sock.once('end', () => {
        if (!settled) {
          finish(new Error(`VM control socket closed before responding to ${method}`));
        }
      });
    });
  }

  private invalidateWorkspaceFilesCache(): void {
    this.cachedWorkspaceFilesAt = 0;
  }

  private getWorkspaceFilesSnapshot(forceRefresh = false): WorkspaceFileShortEntry[] {
    const nowMs = Date.now();
    if (!forceRefresh && nowMs - this.cachedWorkspaceFilesAt < 2_000) {
      return this.cachedWorkspaceFiles;
    }
    this.cachedWorkspaceFiles = listWorkspaceFilesInGrants(this.folderStore.list());
    this.cachedWorkspaceFilesAt = nowMs;
    return this.cachedWorkspaceFiles;
  }

  private buildStage7UiSummary(): {
    explorationPolicy: ExplorationPolicyConfig;
    activeExplorationSlotCount: number;
    explorationSlots: ExplorationSlotPublicView[];
    activeHostCopySession: SanitizedHostCopySessionView | null;
    workspaceFiles: WorkspaceFileShortEntry[];
    activeMultiMergePlan: Omit<MultiNodeMergePlan, 'privateStagingDir'> | null;
    activeMergeStagingSlot: AgentMergeStagingSlotPublicView | null;
    steward: StewardPublicSnapshot | null;
  } {
    const slots = this.explorationSlots.listSlots({ includeInactive: false });
    const activeCount = slots.filter((s) => s.status === 'active' || s.status === 'sealed').length;
    return {
      explorationPolicy: this.explorationSlots.getPolicy(),
      activeExplorationSlotCount: activeCount,
      explorationSlots: slots,
      activeHostCopySession: this.collabLandingService.getActiveHostCopySessionPublic(),
      workspaceFiles: this.getWorkspaceFilesSnapshot(),
      activeMultiMergePlan: this.activeMultiMergePlan,
      activeMergeStagingSlot: this.activeMergeStagingSlot,
      steward: this.stewardHost.getPublicSnapshot(this.activeMultiMergePlan?.mergeId ?? undefined),
    };
  }

  /**
   * Synchronizes `BatonPass Inbox` and enabled human-authorized `user_share` grants into the
   * unified generation-monotonic `DesiredMountTable` without ever disturbing active `explore_slot`
   * or `merge_slot` entries.
   */
  private syncMountTableFromGrants(precomputedInboxDir?: string | null): void {
    const inboxDir =
      precomputedInboxDir !== undefined ? precomputedInboxDir : this.ensureMembraneInboxDirSafe();
    if (inboxDir) {
      try {
        this.mountTable.setSystemInbox(inboxDir, false);
        this.membraneInboxMounted = true;
      } catch (err) {
        console.error(
          '[batonpass:vm] setSystemInbox failed:',
          err instanceof Error ? err.message : err,
        );
      }
    }
    const baseShares = buildInitialVmFolders(
      this.folderStore.toActiveVmShares(),
      null,
      MEMBRANE_INBOX_MOUNT_NAME,
    );
    const grantsByMountName = new Map(
      this.folderStore
        .list()
        .filter((g) => g.enabled)
        .map((g) => [g.mountName.toLowerCase(), g]),
    );
    const validUserShares: UserShareMountInput[] = [];
    for (const share of baseShares) {
      if (inboxDir && isSystemInboxGrantPath(share.hostPath, inboxDir)) continue;
      try {
        const st = fs.lstatSync(share.hostPath);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
      } catch {
        continue;
      }
      const grant = grantsByMountName.get(share.mountName.toLowerCase());
      validUserShares.push({
        mountName: share.mountName,
        hostPath: share.hostPath,
        readOnly: share.readOnly,
        ...(grant ? { grantId: grant.id } : {}),
      });
    }
    try {
      this.mountTable.syncUserShares(validUserShares, {
        grantGeneration: this.folderGrantGeneration,
      });
    } catch (err) {
      console.error(
        '[batonpass:vm] DesiredMountTable.syncUserShares failed, keeping previous user shares:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Hot-syncs the unified generation-monotonic `DesiredMountTable` (`BatonPass Inbox` + enabled
   * `user_share` grants + active `explore_slot`s + active `merge_slot`s) to the running VM with
   * strict serialization and out-of-order rejection (`applyRemoteAck`). Never returns early while
   * a concurrent mount sync is still in flight.
   */
  async syncFoldersToRunningVm(opts?: {
    skipGrantResync?: boolean;
    forcePush?: boolean;
  }): Promise<void> {
    const run = async (): Promise<void> => {
      if (!opts?.skipGrantResync) {
        this.syncMountTableFromGrants();
      }
      if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
        return;
      }
      let forceRemaining = opts?.forcePush === true;
      for (let pass = 0; pass < 6; pass += 1) {
        const targetGen = this.mountTable.getMountGeneration();
        if (
          !forceRemaining &&
          !this.mountTable.shouldApplyGeneration(targetGen) &&
          this.mountTable.isSynced()
        ) {
          break;
        }
        const isForcedPass = forceRemaining;
        forceRemaining = false;
        const folders = this.mountTable.toVmHostShares();
        await this.sendVmRpc('vm.set_folders', {
          folders,
          ...(isForcedPass ? { force: true } : {}),
        });
        this.mountTable.applyRemoteAck(targetGen);
        if (this.mountTable.isSynced()) {
          break;
        }
      }
    };
    const next = this.mountSyncTail.catch(() => {}).then(run);
    this.mountSyncTail = next.catch(() => {});
    await next;
  }

  /**
   * Refreshes Guest macOS VirtioFS `/Volumes/My Shared Files` dcache and verifies that a newly
   * mounted opaque slot directory is visible inside the Guest before returning its `guestPath`.
   * Best-effort when VM is offline, guest agent is disconnected, or automount root is absent.
   */
  private async waitForGuestMountVisible(mountName: string, maxAttempts = 6): Promise<boolean> {
    if (!/^(bp-slot|bp-merge)-[a-z0-9]{4,24}$/.test(mountName)) {
      return false;
    }
    if (!this.vmProc || this.state !== 'running') {
      return true;
    }
    if (!this.agentController.getGuestState().connected) {
      return true;
    }
    const probeCmd =
      `if [ ! -d "${VM_GUEST_SHARED_ROOT}" ]; then echo BP_ROOT_MISSING; ` +
      `elif ls -A "${VM_GUEST_SHARED_ROOT}" >/dev/null 2>&1 && test -d "${VM_GUEST_SHARED_ROOT}/${mountName}"; ` +
      `then echo BP_MOUNT_OK; else echo BP_MOUNT_MISS; fi`;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const res = (await this.sendVmRpc(
          'vm.guest_rpc',
          { method: 'guest.exec', params: { command: probeCmd, timeoutMs: 1_500 }, timeoutMs: 2_500 },
          3_000,
        )) as { stdout?: string } | null;
        const out = typeof res?.stdout === 'string' ? res.stdout : '';
        if (out.includes('BP_MOUNT_OK') || out.includes('BP_ROOT_MISSING')) {
          return true;
        }
      } catch {
        // Guest RPC transiently unavailable: do not tear down a valid host mount.
        return true;
      }
      if (attempt === 1) {
        await this.syncFoldersToRunningVm({ skipGrantResync: true, forcePush: true }).catch(() => {});
      }
      if (attempt + 1 < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    return false;
  }

  /**
   * After releasing one slot while sibling exploration slots remain active, nudge Guest VirtioFS
   * dcache with a fast `ls -A` so sibling slots stay immediately accessible without `ENOENT`.
   */
  private async warmRemainingGuestSlots(): Promise<void> {
    if (!this.vmProc || this.state !== 'running' || !this.agentController.getGuestState().connected) {
      return;
    }
    const activeSlots = this.explorationSlots.listSlots({ status: 'active' });
    if (activeSlots.length === 0) return;
    const validNames = activeSlots
      .map((s) => s.mountName)
      .filter((name) => /^(bp-slot|bp-merge)-[a-z0-9]{4,24}$/.test(name));
    if (validNames.length === 0) return;
    const statChecks = validNames.map((n) => `test -d "${VM_GUEST_SHARED_ROOT}/${n}"`).join('; ');
    const cmd = `ls -A "${VM_GUEST_SHARED_ROOT}" >/dev/null 2>&1; ${statChecks}; true`;
    try {
      await this.sendVmRpc(
        'vm.guest_rpc',
        { method: 'guest.exec', params: { command: cmd, timeoutMs: 1_500 }, timeoutMs: 2_500 },
        3_000,
      );
    } catch {
      // Best-effort dcache refresh only
    }
  }

  /** Pushes live folder count & pending change count to the native VM GlassPanel HUD bar (#134). */
  async syncHudInfoToRunningVm(): Promise<void> {
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }
    const activeFolderCount = this.folderStore.list().filter((g) => g.enabled).length;
    const pendingChangeCount = this.folderRadar.getTotalChangedCount();
    try {
      await this.sendVmRpc('vm.set_hud_info', { activeFolderCount, pendingChangeCount }, 5_000);
    } catch {
      // Older batonpass-vmhost builds without vm.set_hud_info fail gracefully without disrupting VM ops
    }
  }

  async pauseVm(): Promise<VmStudioPayload> {
    await this.sendVmRpc('vm.pause');
    this.state = 'paused';
    this.vmHoverBrake = false;
    this.vmSpatialTool = 'none';
    this.agentController.onVmPaused('vm_paused');
    this.emitStateUpdate();
    return this.buildStudioPayload();
  }

  async resumeVm(opts?: { skipFloorReconcile?: boolean }): Promise<VmStudioPayload> {
    await this.sendVmRpc('vm.resume');
    this.state = 'running';
    if (!opts?.skipFloorReconcile) {
      // Never leak Reconciling (canAgentObserve=true) when resuming while human still holds takeover (#192 #1)
      if (this.vmHumanTakeover) {
        if (this.agentController.getFloorSnapshot().state !== 'Human') {
          this.agentController.beginHumanTakeover();
        }
      } else {
        this.agentController.onVmResumedFromPause();
      }
    }
    this.emitStateUpdate();
    return this.buildStudioPayload();
  }

  async suspendVm(): Promise<VmStudioPayload> {
    this.vmProcessTreeOpen = false;
    if (this.vmHumanTakeover) {
      this.vmHumanTakeover = false;
      await this.setVmHumanControlRpc(false);
    }
    this.vmHoverBrake = false;
    this.vmSpatialTool = 'none';
    this.setVmHandoffNotice(null);
    this.agentController.onVmStopped('vm_suspending');
    this.state = 'suspending';
    this.emitStateUpdate();
    await this.sendVmRpc('vm.suspend', {}, 45_000);
    return this.buildStudioPayload();
  }

  async stopVm(force = false): Promise<VmStudioPayload> {
    this.vmProcessTreeOpen = false;
    if (this.vmHumanTakeover) {
      this.vmHumanTakeover = false;
      await this.setVmHumanControlRpc(false);
    }
    this.vmHoverBrake = false;
    this.vmSpatialTool = 'none';
    this.setVmHandoffNotice(null);
    this.agentController.onVmStopped('vm_stopping');
    await this.sendVmRpc('vm.stop', { force }, 15_000);
    return this.buildStudioPayload();
  }

  /**
   * Human-only shortcut: reads current host clipboard text and sends it into virtual macOS
   * via AF_VSOCK `guest.set_clipboard`. Strictly ZERO MCP exposure (#181).
   */
  async sendClipboardToGuest(): Promise<{ ok: true; charCount: number }> {
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      throw new Error('隔离 macOS 虚拟机当前未运行');
    }
    if (!this.agentController.getGuestState().connected) {
      throw new Error('Guest Agent 尚未连接 — 请先在虚拟 macOS 中运行 BatonPass Tools 里的安装器');
    }
    const text = await Promise.resolve(clipboard.readText());
    if (!text) {
      throw new Error('宿主机剪贴板当前为空（仅支持发送文本内容）');
    }
    if (Buffer.byteLength(text, 'utf8') > 256 * 1024) {
      throw new Error('剪贴板文本超过 256 KiB 安全上限');
    }
    await this.sendVmRpc(
      'vm.guest_rpc',
      { method: 'guest.set_clipboard', params: { text }, timeoutMs: 5_000 },
      8_000,
    );
    this.setVmHandoffNotice(`📋 已发送宿主机剪贴板（${text.length} 字符）到虚拟 macOS，直接 ⌘V 即可粘贴`);
    return { ok: true, charCount: text.length };
  }

  async setVmWindowMode(mode: VmWindowMode): Promise<VmStudioPayload> {
    await this.sendVmRpc('vm.window_mode', { mode });
    this.windowMode = mode;
    this.emitStateUpdate();
    return this.buildStudioPayload();
  }

  async revealVmWindow(): Promise<VmStudioPayload> {
    await this.sendVmRpc('vm.reveal');
    this.windowMode = 'full';
    this.emitStateUpdate();
    return this.buildStudioPayload();
  }

  /**
   * Coalesced single-flight `vm.set_dock_frame` synchronization driven by main Glass window
   * `move` / `resize` / `show` / surface / `pinnedOnTop` changes (#154).
   */
  syncDockFrameFromHost(ctx: GlassDockViewportEvent): void {
    this.lastHostDockCtx = ctx;
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }

    if (!this.vmDocked) {
      // Standalone popped-out VM window manages its own geometry independently
      return;
    }

    // Auto-exit inline Process Tree when switching away from macOS tab or leaving full mode (#315)
    if (this.vmProcessTreeOpen && (ctx.activeSurface !== 'macos' || ctx.displayMode !== 'full')) {
      this.vmProcessTreeOpen = false;
      this.emitStateUpdate();
    }

    // Automatically release human keyboard capture & pause floor fail-closed when switching away (#164/#181)
    if (this.vmHumanTakeover && (ctx.activeSurface !== 'macos' || ctx.displayMode !== 'full')) {
      this.vmHumanTakeover = false;
      this.vmProcessTreeOpen = false;
      this.vmHoverBrake = false;
      this.vmSpatialTool = 'none';
      this.agentController.pauseHumanOnSurfaceSwitch();
      void this.setVmHumanControlRpc(false);
      this.emitStateUpdate();
    } else if (
      (ctx.activeSurface !== 'macos' || ctx.displayMode !== 'full') &&
      (this.agentController.isHoverBrakeActive() || this.vmSpatialTool !== 'none')
    ) {
      // Clear hover soft-brake & exit spatial draw mode if user switched away from docked macOS tab or entered mini/hidden (#218/#225)
      if (this.agentController.isHoverBrakeActive()) {
        this.vmHoverBrake = false;
        this.agentController.setHoverBrake(false);
      }
      if (this.vmSpatialTool !== 'none') {
        void this.setVmSpatialTool('none');
      }
    }

    // Main glass entered 'mini' while on 🖥 macOS tab -> hand off to native 380x240 VM PiP HUD
    if (ctx.activeSurface === 'macos' && ctx.displayMode === 'mini') {
      // Cancel any queued drag/resize dock frame so it never races past vm.window_mode('mini') (#159 #3)
      this.pendingDockPayload = null;
      if (this.windowMode !== 'mini') {
        this.windowMode = 'mini';
        this.lastSentDockKey = null;
        void this.sendVmRpc('vm.window_mode', { mode: 'mini' }, 3_000)
          .then(() => this.emitStateUpdate())
          .catch(() => {});
      }
      return;
    }

    if (ctx.displayMode === 'full' && this.windowMode === 'mini') {
      this.windowMode = 'full';
      this.lastSentDockKey = null;
    }

    const payload = buildVmDockFramePayload({
      docked: true,
      activeSurface: ctx.activeSurface,
      displayMode: ctx.displayMode,
      viewport: ctx.viewport,
      pinnedOnTop: ctx.pinnedOnTop,
      processTreeOpen: this.vmProcessTreeOpen,
    });
    this.enqueueDockFrame(payload, Boolean(ctx.forceOrderFront));
  }

  /**
   * Toggles inline container Process Tree mode (#315):
   * - Opening shrinks the docked `GlassPanel` cleanly to the top-right live card (`compactCard: true`)
   *   without Guest display reconfiguration, releasing keyboard capture if human held takeover.
   * - Closing restores full viewport docking (`compactCard: false`).
   */
  setVmProcessTreeOpen(open: boolean): void {
    const next = Boolean(open);
    if (next && !this.vmDocked && this.vmProc && (this.state === 'running' || this.state === 'paused')) {
      // Allow inspecting process tree even when VM is popped out; docked compactCard only applies while docked
    }
    this.vmProcessTreeOpen = next;
    if (next) {
      if (this.vmHumanTakeover) {
        this.vmHumanTakeover = false;
        this.vmHoverBrake = false;
        this.vmSpatialTool = 'none';
        this.agentController.pauseHumanOnSurfaceSwitch();
        void this.setVmHumanControlRpc(false);
      } else if (this.vmSpatialTool !== 'none') {
        void this.setVmSpatialTool('none');
      }
    }
    if (this.lastHostDockCtx && this.vmProc && (this.state === 'running' || this.state === 'paused')) {
      this.lastSentDockKey = null;
      this.syncDockFrameFromHost({ ...this.lastHostDockCtx, forceOrderFront: true });
    }
    this.emitStateUpdate();
  }

  private forceRaiseDockedVmIfVisible(): void {
    const ctx = this.lastHostDockCtx;
    if (!this.vmDocked || !ctx || ctx.activeSurface !== 'macos' || ctx.displayMode !== 'full') {
      return;
    }
    this.syncDockFrameFromHost({ ...ctx, forceOrderFront: true });
    if (!ctx.pinnedOnTop) {
      setTimeout(() => {
        const latest = this.lastHostDockCtx;
        if (
          this.shuttingDown ||
          !this.vmDocked ||
          !latest ||
          latest.pinnedOnTop ||
          latest.activeSurface !== 'macos' ||
          latest.displayMode !== 'full'
        ) {
          return;
        }
        this.syncDockFrameFromHost({ ...latest, forceOrderFront: true });
      }, 60);
    }
  }

  private enqueueDockFrame(payload: VmDockFramePayload, forceOrderFront = false): void {
    const key = JSON.stringify(payload);
    if (forceOrderFront) {
      this.lastSentDockKey = null;
    } else if (key === this.lastSentDockKey && !this.pendingDockPayload) {
      return;
    }
    this.pendingDockPayload = payload;
    if (!this.dockSyncInFlight) {
      void this.flushDockSyncLoop();
    }
  }

  private async flushDockSyncLoop(): Promise<void> {
    if (this.dockSyncInFlight) return;
    this.dockSyncInFlight = true;
    try {
      while (this.pendingDockPayload) {
        const next = this.pendingDockPayload;
        this.pendingDockPayload = null;
        if (
          !this.vmProc ||
          (this.state !== 'running' && this.state !== 'paused') ||
          !this.vmDocked ||
          this.windowMode === 'mini'
        ) {
          break;
        }
        const key = JSON.stringify(next);
        if (key === this.lastSentDockKey) continue;
        try {
          await this.sendVmRpc(
            'vm.set_dock_frame',
            {
              docked: next.docked,
              visible: next.visible,
              x: next.x,
              y: next.y,
              width: next.width,
              height: next.height,
              pinnedOnTop: next.pinnedOnTop,
              compactCard: Boolean(next.compactCard),
            },
            2_500,
          );
          this.lastSentDockKey = key;
        } catch {
          // Older batonpass-vmhost binaries without vm.set_dock_frame fail gracefully
          break;
        }
      }
    } finally {
      this.dockSyncInFlight = false;
    }
  }

  /** Detaches running virtual macOS into its own standalone floating window with 36px native HUD (#154). */
  async detachVmToStandalone(): Promise<void> {
    this.vmDocked = false;
    this.vmProcessTreeOpen = false;
    this.lastSentDockKey = null;
    this.pendingDockPayload = null;
    if (this.vmProc && (this.state === 'running' || this.state === 'paused')) {
      const payload = buildVmDockFramePayload({
        docked: false,
        activeSurface: this.lastHostDockCtx?.activeSurface ?? 'macos',
        displayMode: 'full',
        viewport: this.lastHostDockCtx?.viewport ?? null,
        pinnedOnTop: this.lastHostDockCtx?.pinnedOnTop ?? true,
      });
      try {
        await this.sendVmRpc('vm.set_dock_frame', { ...payload }, 3_000);
      } catch {
        await this.sendVmRpc('vm.reveal', {}, 3_000).catch(() => {});
      }
      this.windowMode = 'full';
    }
    this.emitStateUpdate();
  }

  /** Re-docks virtual macOS back into the main Glass window's 🖥 macOS tab seamlessly (#154). */
  async redockVmToMainGlass(): Promise<void> {
    this.vmDocked = true;
    this.windowMode = 'full';
    this.lastSentDockKey = null;
    this.pendingDockPayload = null;
    this.onRequestActivateMacosSurface?.();
    // Only send an immediate dock frame if we already hold a real viewport rect (avoid fallback jump-flash, #159 #3)
    if (this.lastHostDockCtx?.viewport) {
      this.syncDockFrameFromHost({
        ...this.lastHostDockCtx,
        activeSurface: 'macos',
        displayMode: 'full',
      });
    }
    this.emitStateUpdate();
  }

  /**
   * Coalesced single-flight `vm.agent_overlay` publisher to `batonpass-vmhost` (#199).
   * - Never displays a visible Agent overlay while human holds control.
   * - Clear payloads (`clear: true`) always preempt queued visible frames.
   * - Gracefully ignores older `batonpass-vmhost` binaries lacking `vm.agent_overlay`.
   */
  private enqueueAgentOverlay(payload: VmAgentOverlayPayload): void {
    if (!this.vmProc || this.shuttingDown) return;
    if (payload.visible && this.vmHumanTakeover) return;
    if (this.state !== 'running' && this.state !== 'paused' && !payload.clear) return;
    this.pendingOverlayPayload = payload;
    if (!this.overlaySyncInFlight) {
      void this.flushAgentOverlayLoop();
    }
  }

  private async flushAgentOverlayLoop(): Promise<void> {
    if (this.overlaySyncInFlight) return;
    this.overlaySyncInFlight = true;
    try {
      while (this.pendingOverlayPayload) {
        const next = this.pendingOverlayPayload;
        this.pendingOverlayPayload = null;
        if (!this.vmProc || this.shuttingDown) break;
        if (next.visible && this.vmHumanTakeover) continue;
        try {
          await this.sendVmRpc(
            'vm.agent_overlay',
            next as unknown as Record<string, unknown>,
            2_000,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Older batonpass-vmhost binaries without vm.agent_overlay fail gracefully
          if (/unknown method|method not found|unsupported/i.test(msg)) {
            this.pendingOverlayPayload = null;
            break;
          }
          // Preserve a queued clear frame if a preceding visible frame failed transiently (#202 #2)
          const queued = this.pendingOverlayPayload as VmAgentOverlayPayload | null;
          if (!queued?.clear) {
            this.pendingOverlayPayload = null;
            break;
          }
        }
      }
    } finally {
      this.overlaySyncInFlight = false;
    }
  }

  /**
   * Coalesced single-flight `vm.set_spatial_state` publisher to `batonpass-vmhost` (#225 Wave 2).
   * Preserves transient `flashBlocked` pulses across coalescing and degrades cleanly on older binaries.
   */
  private enqueueSpatialState(payload: VmSpatialOverlayPayload): void {
    if (!this.vmProc || this.shuttingDown) return;
    if (this.state !== 'running' && this.state !== 'paused') return;
    const prevPending = this.pendingSpatialPayload;
    this.pendingSpatialPayload =
      prevPending?.flashBlocked && !payload.flashBlocked
        ? { ...payload, flashBlocked: prevPending.flashBlocked }
        : payload;
    if (!this.spatialSyncInFlight) {
      void this.flushSpatialStateLoop();
    }
  }

  private async flushSpatialStateLoop(): Promise<void> {
    if (this.spatialSyncInFlight) return;
    this.spatialSyncInFlight = true;
    try {
      while (this.pendingSpatialPayload) {
        const next = this.pendingSpatialPayload;
        this.pendingSpatialPayload = null;
        if (!this.vmProc || this.shuttingDown) break;
        try {
          await this.sendVmRpc(
            'vm.set_spatial_state',
            next as unknown as Record<string, unknown>,
            2_500,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Older batonpass-vmhost binaries without vm.set_spatial_state fail gracefully
          if (/unknown method|method not found|unsupported/i.test(msg)) {
            this.pendingSpatialPayload = null;
            break;
          }
          const queued = this.pendingSpatialPayload as VmSpatialOverlayPayload | null;
          if (!queued) break;
        }
      }
    } finally {
      this.spatialSyncInFlight = false;
    }
  }

  /** Switches host glass spatial drawing tool (`none` | `steer` | `allowFence` | `denyFence`, human-only, 0 MCP exposure). */
  private async setVmSpatialTool(tool: VmSpatialToolKind): Promise<void> {
    this.vmSpatialTool = tool;
    this.emitStateUpdate();
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }
    try {
      await this.sendVmRpc('vm.set_spatial_tool', { tool }, 2_500);
    } catch {
      // Older batonpass-vmhost builds without vm.set_spatial_tool fail gracefully
    }
  }

  /**
   * Coalesced single-flight `vm.set_membrane_hud` publisher to `batonpass-vmhost` (#237 Wave 3).
   * Preserves both persistent co-edit badge (`active`/`badge`) and transient `flashDrop` across coalescing.
   */
  private enqueueMembraneHud(payload: {
    active?: boolean;
    badge?: string;
    flashDrop?: string;
  }): void {
    if (!this.vmProc || this.shuttingDown) return;
    if (this.state !== 'running' && this.state !== 'paused') return;
    const sanitized: { active?: boolean; badge?: string; flashDrop?: string } = {};
    if (typeof payload.active === 'boolean') {
      sanitized.active = payload.active;
    }
    if (typeof payload.badge === 'string') {
      sanitized.badge = payload.badge.trim() ? sanitizeOverlayText(payload.badge, 120) : '';
    }
    if (typeof payload.flashDrop === 'string' && payload.flashDrop.trim()) {
      sanitized.flashDrop = sanitizeOverlayText(payload.flashDrop, 120);
    }
    if (
      sanitized.active === undefined &&
      sanitized.badge === undefined &&
      sanitized.flashDrop === undefined
    ) {
      return;
    }
    const prev = this.pendingMembraneHudPayload;
    this.pendingMembraneHudPayload = prev
      ? {
          ...(sanitized.active !== undefined
            ? { active: sanitized.active }
            : prev.active !== undefined
              ? { active: prev.active }
              : {}),
          ...(sanitized.badge !== undefined
            ? { badge: sanitized.badge }
            : prev.badge !== undefined
              ? { badge: prev.badge }
              : {}),
          ...(sanitized.flashDrop !== undefined
            ? { flashDrop: sanitized.flashDrop }
            : prev.flashDrop !== undefined
              ? { flashDrop: prev.flashDrop }
              : {}),
        }
      : sanitized;
    if (!this.membraneHudSyncInFlight) {
      void this.flushMembraneHudLoop();
    }
  }

  private async flushMembraneHudLoop(): Promise<void> {
    if (this.membraneHudSyncInFlight) return;
    this.membraneHudSyncInFlight = true;
    try {
      while (this.pendingMembraneHudPayload) {
        const next = this.pendingMembraneHudPayload;
        this.pendingMembraneHudPayload = null;
        if (!this.vmProc || this.shuttingDown) break;
        try {
          await this.sendVmRpc(
            'vm.set_membrane_hud',
            next as unknown as Record<string, unknown>,
            2_500,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Older batonpass-vmhost binaries without vm.set_membrane_hud fail gracefully
          if (/unknown method|method not found|unsupported/i.test(msg)) {
            this.pendingMembraneHudPayload = null;
            break;
          }
          const queued = this.pendingMembraneHudPayload as {
            active?: boolean;
            badge?: string;
            flashDrop?: string;
          } | null;
          if (!queued) break;
        }
      }
    } finally {
      this.membraneHudSyncInFlight = false;
    }
  }

  /**
   * Human-only APFS Copy-on-Write sandbox drop ingestor (#237 Wave 3).
   * Clones dropped/picked host paths into private `0o700` `~/Library/Caches/BatonPass/membrane-inbox/<vmId>`
   * (host originals 100% read-only; strictly outside `Library/Application Support/BatonPass`),
   * hot-mounts `BatonPass Inbox` over VirtioFS with zero VM restart, records sanitized guestPaths on `agentController`,
   * and flashes confirmation pill on both Glass toolbar and native VM HUD.
   */
  private async ingestMembraneHostPaths(hostPaths: string[]): Promise<void> {
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }

    const res = await ingestHostPathsIntoMembraneInbox(hostPaths, {
      inboxDir: this.getMembraneInboxDir(),
      cloneBinaryPath: this.binaries.cloneBin,
    });

    if (res.drops.length > 0) {
      this.membraneInboxMounted = true;
      try {
        await this.syncFoldersToRunningVm();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.errorMessage = `沙盒投喂箱挂载同步失败：${msg}`;
        this.enqueueMembraneHud({ flashDrop: '⚠ 沙盒投喂箱同步失败' });
        this.setVmHandoffNotice(`⚠ 文件已克隆但挂载同步失败：${msg}`);
        this.emitStateUpdate();
        throw err;
      }
      this.agentController.recordMembraneDrops(res.drops);
      const first = res.drops[0]!;
      const cloneTag = res.drops.every((d) => d.cloneMethod === 'apfs_clone')
        ? 'APFS 写时复制'
        : '沙盒隔离复制';
      const rejectedSuffix =
        res.rejected.length > 0 ? `（已安全拦截 ${res.rejected.length} 个敏感/不支持项）` : '';
      const flashDrop =
        res.drops.length === 1
          ? `📥 已投喂沙盒：${first.fileName}`
          : `📥 已投喂沙盒 ${res.drops.length} 项（${first.fileName} 等）`;
      this.enqueueMembraneHud({ flashDrop });
      this.setVmHandoffNotice(
        res.drops.length === 1
          ? `📥 已通过${cloneTag}投喂「${first.fileName}」到 ${first.guestPath}（宿主机原件 0 风险）${rejectedSuffix}`
          : `📥 已通过${cloneTag}投喂 ${res.drops.length} 项到 ${res.inboxGuestRoot}（宿主机原件 0 风险）${rejectedSuffix}`,
      );
    } else if (res.rejected.length > 0) {
      const firstRej = res.rejected[0]!;
      this.enqueueMembraneHud({
        flashDrop: `⛔ 已安全拦截 ${res.rejected.length} 项敏感/受限投喂`,
      });
      this.setVmHandoffNotice(
        `⛔ 已安全拦截 ${res.rejected.length} 项投喂：${firstRej.displayName}（${firstRej.reason}）`,
      );
    }
    this.emitStateUpdate();
  }

  /** Human-only native file/folder picker for Permeable File Membrane drop ingest (#237 Wave 3, 0 MCP exposure). */
  private async openMembraneDropPicker(): Promise<void> {
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }
    const picked = await dialog.showOpenDialog({
      title: '选择要投喂到虚拟 macOS 沙盒的文件或文件夹（APFS 写时复制，宿主机原件 0 风险）',
      properties: ['openFile', 'openDirectory', 'multiSelections'],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return;
    }
    await this.ingestMembraneHostPaths(picked.filePaths.slice(0, 12));
  }

  /**
   * Synchronously handles direct click/wheel takeover through the glass on `VZVirtualMachineView` (#199).
   * Swift's `NonActivatingVmPanel` already enabled `isHumanControl` + cleared overlay + passed first input through;
   * here we synchronously revoke Agent FloorArbiter lease, cancel all pending HOLDs, update Glass border to `○ YOU`,
   * lock external host focus PID in SeatManager, and asynchronously ensure RW APFS baselines.
   */
  private handleHoverBrakeEvent(active: boolean): void {
    const next =
      Boolean(active) &&
      !this.vmHumanTakeover &&
      !this.vmTakeoverOpBusy &&
      this.vmSpatialTool === 'none' &&
      this.state === 'running' &&
      !this.agentController.hasActiveHold();
    this.vmHoverBrake = next;
    this.agentController.setHoverBrake(next);
    this.emitStateUpdate();
  }

  private handleDirectGlassHumanTakeover(_trigger: 'pointer' | 'wheel'): void {
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }
    const wasHuman = this.vmHumanTakeover;
    const wasTreeOpen = this.vmProcessTreeOpen;
    this.setVmHandoffNotice(null);
    this.vmProcessTreeOpen = false;
    this.vmHoverBrake = false;
    this.vmSpatialTool = 'none';
    this.vmHumanTakeover = true;
    this.clearAutoFileCheckpointTimer();
    if (wasTreeOpen && this.lastHostDockCtx) {
      this.lastSentDockKey = null;
      this.syncDockFrameFromHost({ ...this.lastHostDockCtx, forceOrderFront: true });
    }
    // Always bump epoch via beginHumanTakeover when transitioning from !wasHuman (e.g. interrupting in-flight handoffVm, #202 #1)
    if (!wasHuman || this.agentController.getFloorSnapshot().state !== 'Human') {
      this.agentController.beginHumanTakeover();
    } else {
      this.enqueueAgentOverlay({ visible: false, clear: true, kind: 'clear' });
    }
    this.stewardHost.abortActiveRuns('human_takeover');
    this.resolveActiveNeedHumanOnTakeover();
    this.emitStateUpdate();
    void this.ensureRwTakeoverBaselines().catch((err) => {
      console.error(
        '[batonpass:vm] async ensureRwTakeoverBaselines (direct glass) failed:',
        err instanceof Error ? err.message : err,
      );
    });
  }

  private async ensureRwTakeoverBaselines(): Promise<void> {
    if (this.rwBaselineInFlight) return;
    this.rwBaselineInFlight = true;
    try {
      const rwGrantsMissingBaseline = this.folderStore
        .list()
        .filter((g) => g.enabled && g.mode === 'rw' && !g.lastSnapshotId);
      let createdBaseline = false;
      for (const g of rwGrantsMissingBaseline) {
        if (this.shuttingDown) break;
        try {
          const snap = await this.workspaceCoordinator.createSnapshot(g.id, '接管基线');
          this.folderStore.recordSnapshot(g.id, snap.snapshotId, snap.createdAt);
          createdBaseline = true;
        } catch (err) {
          console.error(
            `[batonpass:vm] baseline snapshot on takeover skipped for ${g.mountName}:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
      if (createdBaseline && !this.shuttingDown) {
        this.syncFolderRadar();
        this.emitStateUpdate();
      }
    } finally {
      this.rwBaselineInFlight = false;
    }
  }

  /**
   * Human takes over keyboard/mouse & system shortcut capture on the running/paused virtual macOS (#164 / Stage 5A #299).
   * Releases `vmTakeoverOpBusy` immediately once spatial tool & human-control RPC complete, then fires
   * `ensureRwTakeoverBaselines()` asynchronously so slow APFS snapshots never block human takeover responsiveness.
   */
  private resolveActiveNeedHumanOnTakeover(): void {
    const active = this.batonAskManager.getActiveAsk();
    if (active && active.kind === 'need_human' && active.trustedUiNonce) {
      try {
        this.batonAskManager.resolveAsk(active.askId, {
          trustedUiNonce: active.trustedUiNonce,
          status: 'takeover',
        });
      } catch {}
    }
  }

  private async ensureHumanTakeoverFromAsk(): Promise<void> {
    if (!this.vmHumanTakeover && this.agentController.getFloorSnapshot().state !== 'Human') {
      await this.takeoverVm();
    }
    this.forceRaiseDockedVmIfVisible();
  }

  private async handleIncomingGuestCall(ev: {
    connId: number;
    guestReqId: string;
    method: import('@batonpass/protocol').GuestCallMethod;
    params: Record<string, unknown>;
    agent?: AgentSessionIdentity;
  }): Promise<void> {
    const reply = await this.guestCallRouter.handleCall(ev);
    if (this.shuttingDown || !this.vmProc || !this.vmControlSockPath) return;
    try {
      await this.sendVmRpc(
        'vm.guest_call_reply',
        reply.ok
          ? {
              connId: ev.connId,
              guestReqId: ev.guestReqId,
              ok: true,
              result: reply.result,
            }
          : {
              connId: ev.connId,
              guestReqId: ev.guestReqId,
              ok: false,
              code: reply.code,
              error: reply.error,
            },
        10_000,
      );
    } catch (err) {
      console.error(
        `[batonpass:vm] vm.guest_call_reply failed (${ev.method} / ${ev.guestReqId}):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  async takeoverVm(): Promise<void> {
    await runDecoupledHumanTakeover({
      isBusy: () => this.vmTakeoverOpBusy,
      setBusy: (busy) => {
        this.vmTakeoverOpBusy = busy;
      },
      canTakeover: () => Boolean(this.vmProc && (this.state === 'running' || this.state === 'paused')),
      beginSyncState: () => {
        const wasTreeOpen = this.vmProcessTreeOpen;
        this.setVmHandoffNotice(null);
        this.vmProcessTreeOpen = false;
        this.vmHoverBrake = false;
        this.vmSpatialTool = 'none';
        this.vmHumanTakeover = true;
        this.clearAutoFileCheckpointTimer();
        // Synchronously revoke Agent observe/act lease, cancel pending VM Commit Card HOLDs & clear overlay (#181/#199/#211)
        this.agentController.beginHumanTakeover();
        this.stewardHost.abortActiveRuns('human_takeover');
        this.resolveActiveNeedHumanOnTakeover();
        if (wasTreeOpen && this.lastHostDockCtx) {
          this.lastSentDockKey = null;
          this.syncDockFrameFromHost({ ...this.lastHostDockCtx, forceOrderFront: true });
        }
        this.emitStateUpdate();
      },
      clearSpatialTool: () => this.setVmSpatialTool('none'),
      enableHumanControl: () => this.setVmHumanControlRpc(true),
      triggerAsyncBaselines: () => this.ensureRwTakeoverBaselines(),
      onAsyncBaselineError: (err) => {
        console.error(
          '[batonpass:vm] async ensureRwTakeoverBaselines failed:',
          err instanceof Error ? err.message : err,
        );
      },
    });
  }

  /**
   * Human hands control back to the Agent inside virtual macOS (#164):
   * - Releases keyboard capture without hiding or flickering the VM display;
   * - Auto-resumes VM if paused;
   * - Returns OS focus cleanly back to the user's prior foreground app;
   * - Immediately scans shared folders via non-blocking async FSEvents radar and notifies if edits are ready for Handoff Brief.
   */
  async handoffVm(): Promise<void> {
    if (this.vmTakeoverOpBusy) return;
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }
    this.vmTakeoverOpBusy = true;
    const handoffStartEpoch = this.agentController.getFloorSnapshot().epoch;
    try {
      this.vmHumanTakeover = false;
      this.vmProcessTreeOpen = false;
      this.vmHoverBrake = false;
      this.agentController.setHoverBrake(false);
      await this.setVmHumanControlRpc(false);
      if (this.vmHumanTakeover) return;

      if (this.state === 'paused') {
        await this.resumeVm({ skipFloorReconcile: true }).catch((err) => {
          console.error(
            '[batonpass:vm] auto-resume on handoff failed:',
            err instanceof Error ? err.message : err,
          );
        });
      }
      if (this.vmHumanTakeover) return;

      this.syncFolderRadar();
      await this.folderRadar.refreshNowAsync();
      this.lastRadarRefreshAt = Date.now();
      if (this.vmHumanTakeover) return;
      const changed = this.folderRadar.getTotalChangedCount();
      await this.syncHudInfoToRunningVm();
      if (this.vmHumanTakeover) return;

      // Transition FloorArbiter Human/Paused -> Reconciling and capture VmHumanDelta (#181/#202 #1)
      const floorBefore = this.agentController.getFloorSnapshot();
      if (floorBefore.epoch !== handoffStartEpoch) return;
      let handoffCommitted = true;
      let handoffRecordFailureWarning: string | null = null;
      if (floorBefore.state === 'Human' || floorBefore.state === 'Paused') {
        try {
          const handoffRes = await this.agentController.completeHumanHandoff();
          if (
            handoffRes.delta &&
            Array.isArray(handoffRes.delta.pinnedHumanEdits) &&
            handoffRes.delta.pinnedHumanEdits.length > 0
          ) {
            const pos = this.processTree.getPositions();
            const wsRev = this.agentController.getTimelineState().workspaceRevision;
            const persistRes = recordObservedHandoffEdits({
              edits: handoffRes.delta.pinnedHumanEdits,
              branchId: pos.liveBranchId,
              anchorNodeId: pos.liveHeadNodeId,
              workspaceRevision: wsRev,
              deltaVersion: handoffRes.delta.deltaVersion,
              recordDecision: (input) => this.humanDecisionStore.recordDecision(input),
            });
            if (persistRes.failedCount > 0 && persistRes.warningMessage) {
              handoffRecordFailureWarning = persistRes.warningMessage;
              this.handoffRecordWriteFailed = {
                message: persistRes.warningMessage,
                at: Date.now(),
              };
              console.error(
                '[batonpass:vm] failed to persist observed human_edit handoff records:',
                persistRes.errorMessages.join(' ; '),
              );
            } else {
              this.handoffRecordWriteFailed = null;
            }
          } else {
            this.handoffRecordWriteFailed = null;
          }
        } catch (err) {
          handoffCommitted = false;
          console.error(
            '[batonpass:vm] completeHumanHandoff failed:',
            err instanceof Error ? err.message : err,
          );
        }
      }
      if (this.vmHumanTakeover || !handoffCommitted) return;

      // Content-dirty handoff checkpoint: only snapshots if human actually modified RW shared files
      await this.captureContentDirtyCheckpointIfNeeded('handoff').catch((err) => {
        console.error(
          '[batonpass:vm] handoff checkpoint failed:',
          err instanceof Error ? err.message : err,
        );
      });
      if (this.vmHumanTakeover) return;

      if (handoffRecordFailureWarning) {
        this.setVmHandoffNotice(handoffRecordFailureWarning, 15_000);
      } else {
        this.setVmHandoffNotice(
          changed > 0
            ? `已交还并生成人类改动摘要（共享目录 ${changed} 处改动）— 等待 Agent 确认 ack_delta 或点【🤝 交接摘要】`
            : '已交还控制权并生成改动摘要（不抢宿主机焦点）— 等待 Agent 确认 ack_delta 后恢复写入',
        );
      }
      this.emitStateUpdate();
      this.onRequestRestoreHostFocus?.();
    } finally {
      this.vmTakeoverOpBusy = false;
    }
  }

  /**
   * Pops the native macOS `⋯` secondary menu (`NSPopUpMenuWindowLevel = 101`, strictly above docked
   * `GlassPanel` level 4) for the slimmed-down 4-button macOS toolbar (#249 Wave 3.5; 0 MCP exposure).
   */
  popupVmMoreMenu(win: BrowserWindow, anchor?: { x: number; y: number }): void {
    if (!win || win.isDestroyed()) return;
    const guest = this.agentController.getGuestState();
    const spatial = this.agentController.getSpatialSummary();
    const membrane = this.agentController.getMembraneSummary();
    const timelineCounts = this.agentController.getTimelineCounts();
    const activeFolderCount = this.folderStore.list().filter((g) => g.enabled).length;
    const folderChangedCount = this.folderRadar.getTotalChangedCount();

    const disk = inspectVmBundleOnDisk(this.getVmDir());
    const audioCfg = this.resolveEffectiveAudioConfig(disk);
    const specs = buildVmMoreMenuItems({
      state: this.state,
      docked: this.vmDocked,
      guestConnected: guest.connected,
      guestPermsReady: Boolean(guest.permissions.accessibility && guest.permissions.screenRecording),
      spatialTool: this.vmSpatialTool,
      spatialFenceCount: spatial.fenceCount,
      spatialDirectiveCount: spatial.directiveCount,
      membraneDropCount: membrane.pendingDropCount,
      activeFolderCount,
      folderChangedCount,
      timelineStepCount: timelineCounts.stepCount,
      timelineCheckpointCount: timelineCounts.checkpointCount,
      trajectoryRecordingEnabled: timelineCounts.recordingEnabled,
      trajectoryRecordingStatus: timelineCounts.recordingStatus,
      recoveryRequired: timelineCounts.recoveryRequired,
      hasPendingRewind: Boolean(timelineCounts.pendingRewind),
      audioOutputEnabled: audioCfg.audioOutputEnabled,
      microphoneEnabled: audioCfg.microphoneEnabled,
      micPermission: audioCfg.micPermission,
    });

    const template: MenuItemConstructorOptions[] = specs.map((item) => {
      if (item.type === 'separator') {
        return { type: 'separator' };
      }
      if (item.type === 'header') {
        return { label: item.label, enabled: false };
      }
      return {
        type: item.type,
        label: item.label,
        enabled: item.enabled,
        ...(item.type === 'checkbox' ? { checked: Boolean(item.checked) } : {}),
        click: () => {
          void this.handleGlassVmAction(item.action);
        },
      };
    });

    const menu = Menu.buildFromTemplate(template);
    menu.popup({
      window: win,
      ...(anchor ? { x: anchor.x, y: anchor.y } : {}),
      callback: () => {
        this.forceRaiseDockedVmIfVisible();
      },
    });
  }

  /** Handles human-only toolbar/card actions dispatched from the main Glass window's 🖥 macOS tab (#154 / #164). */
  async handleGlassVmAction(action: GlassVmUiActionKind): Promise<void> {
    try {
      switch (action) {
        case 'open_studio':
          await this.openStudioWindow();
          break;
        case 'open_handoff':
          await this.openStudioWindow({ autoOpenHandoff: true });
          break;
        case 'open_collab_desk':
          await this.openCollabDeskWindow();
          break;
        case 'show_guest_agent_guide':
          await this.openStudioWindow({ showGuestAgentGuide: true });
          break;
        case 'focus_active_ask':
          this.batonAskCardHost.focusActiveAsk();
          break;
        case 'toggle_microphone': {
          const disk = inspectVmBundleOnDisk(this.getVmDir());
          const cur = this.resolveEffectiveAudioConfig(disk);
          const res = await this.setAudioConfig({ microphoneEnabled: !cur.microphoneEnabled });
          if (res.microphoneEnabled && res.permissionDenied) {
            this.setVmHandoffNotice(
              '⚠️ 已开启虚拟麦克风，但宿主机未授麦克风权限 — 请在「系统设置 → 隐私与安全性 → 麦克风」勾选 BatonPass 后重启虚拟机',
              11_000,
            );
          } else if (res.microphoneEnabled) {
            this.setVmHandoffNotice(
              res.requiresRestart
                ? '🎙 已开启虚拟麦克风，重启隔离 macOS 后生效（支持 MiniSkydive 全双工语音）'
                : '🎙 已开启虚拟麦克风，下次启动隔离 macOS 自动生效',
              8_000,
            );
          } else {
            this.setVmHandoffNotice(
              res.requiresRestart
                ? '🔇 已关闭虚拟麦克风，重启隔离 macOS 后生效'
                : '🔇 已关闭虚拟麦克风',
              6_000,
            );
          }
          this.emitStateUpdate();
          this.forceRaiseDockedVmIfVisible();
          break;
        }
        case 'send_clipboard':
          await this.sendClipboardToGuest();
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'start_vm':
          this.vmDocked = true;
          await this.startVm();
          break;
        case 'pause_vm':
          await this.pauseVm();
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'resume_vm':
          await this.resumeVm();
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'suspend_vm':
          await this.suspendVm();
          break;
        case 'stop_vm':
          await this.stopVm(false);
          break;
        case 'restart_vm':
          await this.restartVm();
          break;
        case 'detach_vm':
          await this.detachVmToStandalone();
          break;
        case 'redock_vm':
          await this.redockVmToMainGlass();
          break;
        case 'takeover':
          await this.takeoverVm();
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'handoff':
          await this.handoffVm();
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'spatial_tool_steer':
          await this.setVmSpatialTool(this.vmSpatialTool === 'steer' ? 'none' : 'steer');
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'spatial_tool_allow':
          await this.setVmSpatialTool(this.vmSpatialTool === 'allowFence' ? 'none' : 'allowFence');
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'spatial_tool_deny':
          await this.setVmSpatialTool(this.vmSpatialTool === 'denyFence' ? 'none' : 'denyFence');
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'spatial_clear':
          this.agentController.clearSpatialState();
          await this.setVmSpatialTool('none');
          this.setVmHandoffNotice('已清除所有电子围栏与空间指引');
          this.emitStateUpdate();
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'membrane_drop_picker':
          await this.openMembraneDropPicker();
          this.forceRaiseDockedVmIfVisible();
          break;
        case 'open_timeline':
          await this.openTimelineWindow();
          break;
        case 'toggle_process_tree':
          this.setVmProcessTreeOpen(!this.vmProcessTreeOpen);
          break;
        case 'open_process_tree':
          this.setVmProcessTreeOpen(true);
          break;
        case 'exit_process_tree':
          this.setVmProcessTreeOpen(false);
          break;
        case 'mark_here': {
          this.markProcessTreeBookmark();
          this.forceRaiseDockedVmIfVisible();
          break;
        }
        case 'create_checkpoint': {
          const cp = await this.captureTimelineCheckpoint('manual', '手动检查点');
          this.setVmHandoffNotice(`📸 已记录时间轴检查点「${cp.label}」(#${cp.seq})`);
          this.emitStateUpdate();
          this.forceRaiseDockedVmIfVisible();
          break;
        }
        case 'toggle_trajectory_recording': {
          const next = !this.agentController.getTimelineCounts().recordingEnabled;
          const status = await this.setTrajectoryRecording(next);
          if (status === 'on') {
            this.setVmHandoffNotice('⏺ 已开启操作轨迹录制（Guest 已确认开始录制）');
          } else if (status === 'off') {
            this.setVmHandoffNotice('⏸ 已停止操作轨迹录制（Guest 已确认停录并清空缓冲）');
          } else if (status === 'pending_stop') {
            this.setVmHandoffNotice('⏳ 宿主机已停收，正在等待 Guest 确认停录…');
          } else {
            this.setVmHandoffNotice('⚠️ 宿主机已停收，Guest 未确认停录（请检查 Guest 连接或升级 Guest Agent）');
          }
          this.emitStateUpdate();
          this.forceRaiseDockedVmIfVisible();
          break;
        }
        case 'export_trajectory_jsonl': {
          const exported = await this.exportTrajectoryJsonlWithDialog();
          if (exported.ok) {
            this.setVmHandoffNotice(`📄 已导出脱敏操作轨迹 JSONL（${exported.lineCount} 行）`);
            this.emitStateUpdate();
          }
          this.forceRaiseDockedVmIfVisible();
          break;
        }
      }
    } catch (err) {
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.emitStateUpdate();
    }
  }

  async handleTrayQuickAction(action: 'pause' | 'resume' | 'mini' | 'full' | 'suspend'): Promise<void> {
    try {
      if (action === 'pause') await this.pauseVm();
      else if (action === 'resume') await this.resumeVm();
      else if (action === 'mini') await this.setVmWindowMode('mini');
      else if (action === 'full') await this.setVmWindowMode('full');
      else if (action === 'suspend') await this.suspendVm();
    } catch (err) {
      console.error('[batonpass:vm] tray quick action failed:', err instanceof Error ? err.message : err);
    }
  }

  private async handleStudioInvoke(req: Record<string, unknown> | null): Promise<Record<string, unknown>> {
    const action = typeof req?.action === 'string' ? req.action : '';

    switch (action) {
      case 'get_state':
        return { ok: true, payload: this.buildStudioPayload() };

      case 'refresh_preflight': {
        const payload = await this.runPreflight(Boolean(req?.fetchRestoreInfo));
        return { ok: true, payload };
      }

      case 'set_storage_dir': {
        if (typeof req?.storageDir !== 'string') {
          return { ok: false, error: 'Missing storageDir' };
        }
        const payload = this.setStorageDir(req.storageDir);
        return { ok: true, payload };
      }

      case 'vm.set_config': {
        const payload = this.setVmConfig({
          preset: req?.preset,
          cpuCount: req?.cpuCount,
          memoryGb: req?.memoryGb,
          diskGb: req?.diskGb,
        });
        return { ok: true, payload };
      }

      case 'set_audio_config': {
        const audioRes = await this.setAudioConfig({
          ...(typeof req?.audioOutputEnabled === 'boolean'
            ? { audioOutputEnabled: req.audioOutputEnabled }
            : {}),
          ...(typeof req?.microphoneEnabled === 'boolean'
            ? { microphoneEnabled: req.microphoneEnabled }
            : {}),
        });
        return {
          ok: true,
          ...audioRes,
          payload: this.buildStudioPayload(),
        };
      }

      case 'open_mic_settings': {
        if (process.platform === 'darwin') {
          await shell.openExternal(
            'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
          );
        }
        return { ok: true, payload: this.buildStudioPayload() };
      }

      case 'vm_restart': {
        const payload = await this.restartVm();
        return { ok: true, payload };
      }

      case 'pick_local_ipsw': {
        const dialogOpts = {
          title: '选择 Apple 官方 macOS Restore IPSW 文件',
          properties: ['openFile' as const],
          filters: [{ name: 'Apple Restore Image', extensions: ['ipsw'] }],
        };
        const picked =
          this.studioWindow && !this.studioWindow.isDestroyed()
            ? await dialog.showOpenDialog(this.studioWindow, dialogOpts)
            : await dialog.showOpenDialog(dialogOpts);
        if (picked.canceled || picked.filePaths.length === 0) {
          return { ok: false, cancelled: true };
        }
        const ipswPath = path.resolve(picked.filePaths[0]!);
        this.lastPickedIpswPath = ipswPath;
        return { ok: true, ipswPath };
      }

      case 'start_install': {
        const ipsw = typeof req?.localIpswPath === 'string' ? req.localIpswPath : undefined;
        const payload = await this.startInstall(ipsw);
        return { ok: true, payload };
      }

      case 'cancel_install': {
        const payload = this.cancelInstall();
        return { ok: true, payload };
      }

      case 'vm_start': {
        const payload = await this.startVm();
        return { ok: true, payload };
      }

      case 'vm_pause': {
        const payload = await this.pauseVm();
        return { ok: true, payload };
      }

      case 'vm_resume': {
        const payload = await this.resumeVm();
        return { ok: true, payload };
      }

      case 'vm_suspend': {
        const payload = await this.suspendVm();
        return { ok: true, payload };
      }

      case 'vm_stop': {
        const payload = await this.stopVm(Boolean(req?.force));
        return { ok: true, payload };
      }

      case 'vm_window_mode': {
        const mode = req?.mode;
        if (mode !== 'full' && mode !== 'mini' && mode !== 'hidden') {
          return { ok: false, error: 'Invalid VM window mode' };
        }
        const payload = await this.setVmWindowMode(mode);
        return { ok: true, payload };
      }

      case 'vm_reveal': {
        const payload = await this.revealVmWindow();
        return { ok: true, payload };
      }

      case 'vm.snapshot_create': {
        if (this.vmSnapshotBusy) {
          return { ok: false, error: '正在执行整机快照/还原操作，请稍候' };
        }
        if (this.installProc || this.vmProc) {
          return { ok: false, error: '请先关机后再创建整机干净母盘快照' };
        }
        this.refreshInstalledDiskState();
        const vmDir = this.getVmDir();
        const disk = inspectVmBundleOnDisk(vmDir);
        if (!disk.installed) {
          return { ok: false, error: '尚未部署隔离 macOS 虚拟机' };
        }
        if (disk.hasSavedState || this.state !== 'stopped') {
          return { ok: false, error: '仅在已关机（且无挂起内存态）时允许创建整机干净母盘快照' };
        }
        const label =
          typeof req?.label === 'string' && req.label.trim()
            ? req.label.trim().slice(0, 48)
            : '干净母盘';
        const isGolden = typeof req?.isGolden === 'boolean' ? req.isGolden : true;
        this.vmSnapshotBusy = true;
        this.emitStateUpdate();
        try {
          const snapshot = await this.vmDiskSnapshots.createVmSnapshot(vmDir, {
            label,
            isGolden,
            vmState: this.state,
          });
          this.vmSnapshotBusy = false;
          return { ok: true, snapshot, payload: this.buildStudioPayload() };
        } finally {
          this.vmSnapshotBusy = false;
          this.emitStateUpdate();
        }
      }

      case 'vm.snapshot_restore': {
        if (this.vmSnapshotBusy) {
          return { ok: false, error: '正在执行整机快照/还原操作，请稍候' };
        }
        if (this.installProc || this.vmProc) {
          return { ok: false, error: '请先关机后再还原整机母盘快照' };
        }
        if (typeof req?.snapshotId !== 'string' || !req.snapshotId.trim()) {
          return { ok: false, error: 'Missing snapshotId' };
        }
        this.refreshInstalledDiskState();
        const vmDir = this.getVmDir();
        const disk = inspectVmBundleOnDisk(vmDir);
        if (!disk.installed || this.state !== 'stopped') {
          return { ok: false, error: '请先关闭隔离 macOS 虚拟机后再还原整机母盘' };
        }
        this.vmSnapshotBusy = true;
        this.emitStateUpdate();
        try {
          const res = await this.vmDiskSnapshots.restoreVmSnapshot(vmDir, req.snapshotId.trim(), {
            vmState: this.state,
          });
          this.refreshInstalledDiskState();
          this.vmSnapshotBusy = false;
          return {
            ok: true,
            restoredSnapshotId: res.restoredSnapshotId,
            undoSnapshotId: res.undoSnapshotId,
            payload: this.buildStudioPayload(),
          };
        } finally {
          this.vmSnapshotBusy = false;
          this.emitStateUpdate();
        }
      }

      case 'vm.snapshot_delete': {
        if (this.vmSnapshotBusy) {
          return { ok: false, error: '正在执行整机快照/还原操作，请稍候' };
        }
        if (this.installProc || this.vmProc) {
          return { ok: false, error: '安装或运行期间不可删除整机快照' };
        }
        if (typeof req?.snapshotId !== 'string' || !req.snapshotId.trim()) {
          return { ok: false, error: 'Missing snapshotId' };
        }
        const deleted = this.vmDiskSnapshots.deleteVmSnapshot(this.getVmDir(), req.snapshotId.trim());
        this.emitStateUpdate();
        return { ok: deleted, payload: this.buildStudioPayload() };
      }

      case 'vm.expand_disk': {
        if (this.vmSnapshotBusy) {
          return { ok: false, error: '正在执行整机快照或磁盘扩容操作，请稍候' };
        }
        if (this.installProc || this.vmProc) {
          return { ok: false, error: '请先正常关机后再扩容虚拟磁盘' };
        }
        const rawTarget = req?.targetDiskGb;
        if (
          typeof rawTarget !== 'number' ||
          !Number.isFinite(rawTarget) ||
          !Number.isInteger(rawTarget) ||
          rawTarget <= 0 ||
          rawTarget > MAX_DISK_GB
        ) {
          return { ok: false, error: `目标容量必须为不超过 ${MAX_DISK_GB} GB 的正整数` };
        }
        this.refreshInstalledDiskState();
        const vmDir = this.getVmDir();
        const disk = inspectVmBundleOnDisk(vmDir);
        if (!disk.installed) {
          return { ok: false, error: '尚未部署隔离 macOS 虚拟机' };
        }
        if (disk.hasSavedState || this.state !== 'stopped') {
          return { ok: false, error: '请先正常关机（非挂起）后再扩容虚拟磁盘' };
        }
        const GIB = 1024 ** 3;
        const currentDiskGb = Math.max(MIN_DISK_GB, Math.round(disk.diskProvisionedBytes / GIB));
        if (rawTarget <= currentDiskGb) {
          return {
            ok: false,
            error: `仅支持无损扩容：目标容量 (${rawTarget} GB) 必须严格大于当前容量 (${currentDiskGb} GB)`,
          };
        }

        this.vmSnapshotBusy = true;
        this.emitStateUpdate();
        try {
          // 1. Auto-snapshot via APFS CoW before modifying disk.img for instant rollback safety (#171)
          const backup = await this.vmDiskSnapshots.createVmSnapshot(vmDir, {
            label: `扩容前备份 (${currentDiskGb}G→${rawTarget}G)`,
            isGolden: false,
            vmState: this.state,
          });
          // 2. Grow-only sparse ftruncate + automatic GPT recovery relocation + atomic vm-config.json update
          const expanded = expandVmSparseDiskOnDisk(vmDir, rawTarget);
          if (this.selectedConfig) {
            this.selectedConfig = {
              ...this.selectedConfig,
              diskGb: expanded.newGb,
              diskSizeBytes: expanded.newBytes,
            };
          }
          this.lastDiskExpandInfo = {
            previousGb: expanded.previousGb,
            newGb: expanded.newGb,
            recoveryRelocated: expanded.recoveryRelocated,
            freedGapBytes: expanded.freedGapBytes,
            backupSnapshotId: backup.snapshotId,
            expandedAt: Date.now(),
            guestCommand: GUEST_APFS_RESIZE_COMMAND,
          };
          this.refreshInstalledDiskState();
          this.vmSnapshotBusy = false;
          return {
            ok: true,
            expanded,
            backupSnapshotId: backup.snapshotId,
            lastDiskExpandInfo: this.lastDiskExpandInfo,
            payload: this.buildStudioPayload(),
          };
        } finally {
          this.vmSnapshotBusy = false;
          this.emitStateUpdate();
        }
      }

      case 'vm.relocate_recovery': {
        if (this.vmSnapshotBusy) {
          return { ok: false, error: '正在执行整机快照或磁盘扩容操作，请稍候' };
        }
        if (this.installProc || this.vmProc) {
          return { ok: false, error: '请先正常关机后再迁移恢复分区' };
        }
        this.refreshInstalledDiskState();
        const vmDir = this.getVmDir();
        const disk = inspectVmBundleOnDisk(vmDir);
        if (!disk.installed) {
          return { ok: false, error: '尚未部署隔离 macOS 虚拟机' };
        }
        if (disk.hasSavedState || this.state !== 'stopped') {
          return { ok: false, error: '请先正常关机（非挂起）后再迁移恢复分区' };
        }
        if (!disk.needsRecoveryRelocation) {
          return { ok: false, error: '当前虚拟磁盘的恢复分区已在盘尾，无需迁移' };
        }
        const GIB = 1024 ** 3;
        const currentDiskGb = Math.max(MIN_DISK_GB, Math.round(disk.diskProvisionedBytes / GIB));

        this.vmSnapshotBusy = true;
        this.emitStateUpdate();
        try {
          const backup = await this.vmDiskSnapshots.createVmSnapshot(vmDir, {
            label: `恢复分区迁移前备份 (${currentDiskGb}G)`,
            isGolden: false,
            vmState: this.state,
          });
          const expanded = expandVmSparseDiskOnDisk(vmDir, currentDiskGb, {
            allowRelocateOnly: true,
          });
          this.lastDiskExpandInfo = {
            previousGb: expanded.previousGb,
            newGb: expanded.newGb,
            recoveryRelocated: expanded.recoveryRelocated,
            freedGapBytes: expanded.freedGapBytes,
            backupSnapshotId: backup.snapshotId,
            expandedAt: Date.now(),
            guestCommand: GUEST_APFS_RESIZE_COMMAND,
          };
          this.refreshInstalledDiskState();
          this.vmSnapshotBusy = false;
          return {
            ok: true,
            expanded,
            backupSnapshotId: backup.snapshotId,
            lastDiskExpandInfo: this.lastDiskExpandInfo,
            payload: this.buildStudioPayload(),
          };
        } finally {
          this.vmSnapshotBusy = false;
          this.emitStateUpdate();
        }
      }

      case 'vm.copy_disk_resize_cmd': {
        // Strictly writes hardcoded safe guest diskutil constant — NEVER accepts arbitrary renderer text (#171)
        clipboard.writeText(GUEST_APFS_RESIZE_COMMAND);
        return { ok: true, command: GUEST_APFS_RESIZE_COMMAND };
      }

      case 'vm.dismiss_disk_expand_guide': {
        this.lastDiskExpandInfo = null;
        this.emitStateUpdate();
        return { ok: true, payload: this.buildStudioPayload() };
      }

      case 'vm.send_clipboard_to_guest': {
        const sent = await this.sendClipboardToGuest();
        return { ...sent, payload: this.buildStudioPayload() };
      }

      case 'pick_and_add_folder': {
        const mode: FolderAccessMode = req?.mode === 'rw' ? 'rw' : 'ro';
        const dialogOpts = {
          title: '选择要授权给隔离 macOS 的宿主机工作文件夹',
          properties: ['openDirectory' as const],
        };
        const picked =
          this.studioWindow && !this.studioWindow.isDestroyed()
            ? await dialog.showOpenDialog(this.studioWindow, dialogOpts)
            : await dialog.showOpenDialog(dialogOpts);
        if (picked.canceled || picked.filePaths.length === 0) {
          return { ok: false, cancelled: true };
        }
        const grant = this.folderStore.add(picked.filePaths[0]!, mode);
        this.folderGrantGeneration += 1;
        this.mountTable.bumpGrantGeneration(this.folderGrantGeneration);
        this.invalidateWorkspaceFilesCache();
        this.syncFolderRadar();
        await this.syncFoldersToRunningVm();
        await this.syncHudInfoToRunningVm();
        this.emitStateUpdate();
        return { ok: true, grant, payload: this.buildStudioPayload() };
      }

      case 'set_folder_mode': {
        if (typeof req?.id !== 'string' || (req?.mode !== 'ro' && req?.mode !== 'rw')) {
          return { ok: false, error: 'Invalid folder mode parameters' };
        }
        const grant = this.folderStore.setMode(req.id, req.mode);
        this.folderGrantGeneration += 1;
        this.mountTable.bumpGrantGeneration(this.folderGrantGeneration);
        if (req.mode === 'ro') {
          this.explorationSlots.revokeSlotsForGrant(req.id, this.folderGrantGeneration);
          this.revokeActiveMergesForGrant(req.id);
          this.stewardHost.onGrantRevoked(req.id, this.folderGrantGeneration, 'grant_downgraded_ro');
        }
        this.invalidateWorkspaceFilesCache();
        this.syncFolderRadar();
        await this.syncFoldersToRunningVm();
        await this.syncHudInfoToRunningVm();
        this.emitStateUpdate();
        return { ok: true, grant, payload: this.buildStudioPayload() };
      }

      case 'set_folder_enabled': {
        if (typeof req?.id !== 'string' || typeof req?.enabled !== 'boolean') {
          return { ok: false, error: 'Invalid folder enabled parameters' };
        }
        const grant = this.folderStore.setEnabled(req.id, req.enabled);
        this.folderGrantGeneration += 1;
        this.mountTable.bumpGrantGeneration(this.folderGrantGeneration);
        if (!req.enabled) {
          this.explorationSlots.revokeSlotsForGrant(req.id, this.folderGrantGeneration);
          this.revokeActiveMergesForGrant(req.id);
          this.stewardHost.onGrantRevoked(req.id, this.folderGrantGeneration, 'grant_disabled');
        }
        this.invalidateWorkspaceFilesCache();
        this.syncFolderRadar();
        await this.syncFoldersToRunningVm();
        await this.syncHudInfoToRunningVm();
        this.emitStateUpdate();
        return { ok: true, grant, payload: this.buildStudioPayload() };
      }

      case 'remove_folder': {
        if (typeof req?.id !== 'string') {
          return { ok: false, error: 'Missing folder grant id' };
        }
        const removed = this.folderStore.remove(req.id);
        this.folderGrantGeneration += 1;
        this.mountTable.bumpGrantGeneration(this.folderGrantGeneration);
        this.explorationSlots.revokeSlotsForGrant(req.id, this.folderGrantGeneration);
        this.revokeActiveMergesForGrant(req.id);
        this.stewardHost.onGrantRevoked(req.id, this.folderGrantGeneration, 'grant_removed');
        this.invalidateWorkspaceFilesCache();
        this.syncFolderRadar();
        await this.syncFoldersToRunningVm();
        await this.syncHudInfoToRunningVm();
        this.emitStateUpdate();
        return { ok: removed, payload: this.buildStudioPayload() };
      }

      case 'create_snapshot': {
        if (typeof req?.id !== 'string') {
          return { ok: false, error: 'Missing folder grant id' };
        }
        const grant = this.requireRwGrant(req.id);
        const label = typeof req?.label === 'string' ? req.label.slice(0, 64) : undefined;
        const snapshot = await this.workspaceCoordinator.createSnapshot(grant.id, label);
        this.folderStore.recordSnapshot(grant.id, snapshot.snapshotId, snapshot.createdAt);
        this.syncFolderRadar();
        await this.folderRadar.refreshNowAsync(grant.id);
        await this.syncHudInfoToRunningVm();
        this.emitStateUpdate();
        return { ok: true, snapshot, payload: this.buildStudioPayload() };
      }

      case 'vm.folder_diff':
      case 'preview_restore': {
        if (typeof req?.id !== 'string') {
          return { ok: false, error: 'Missing folder grant id' };
        }
        const grant = this.requireRwGrant(req.id);
        const snaps = this.timeMachine.listSnapshots(grant.id);
        const targetSnap =
          (grant.lastSnapshotId ? snaps.find((s) => s.snapshotId === grant.lastSnapshotId) : null) ??
          snaps[0] ??
          null;
        if (!targetSnap) {
          return { ok: false, error: '尚未为该目录创建过 APFS 快照' };
        }
        const diff = await this.timeMachine.previewDiffAsync(grant.hostPath, targetSnap.snapshotPath);
        return { ok: true, snapshotId: targetSnap.snapshotId, diff };
      }

      case 'restore_snapshot': {
        if (typeof req?.id !== 'string' || typeof req?.snapshotId !== 'string') {
          return { ok: false, error: 'Missing grant id or snapshotId' };
        }
        const restored = await this.executeSingleFolderRestore(req.id, req.snapshotId);
        return {
          ok: true,
          diff: restored.diff,
          undoSnapshotId: restored.undoSnapshotId,
          verified: restored.verified,
          workspaceRevision: restored.workspaceRevision,
          payload: this.buildStudioPayload(),
        };
      }

      case 'acknowledge_recovery': {
        await this.acknowledgeWorkspaceRecovery(
          typeof req?.reason === 'string' ? req.reason.slice(0, 200) : undefined,
        );
        return { ok: true, payload: this.buildStudioPayload() };
      }

      case 'vm.folder_handoff_brief': {
        const grantId =
          typeof req?.grantId === 'string' && req.grantId.trim() ? req.grantId.trim() : undefined;
        const { brief } = await this.computeFolderHandoffBrief(grantId);
        return { ok: true, brief };
      }

      case 'vm.folder_handoff_copy': {
        const markSynced = Boolean(req?.markSynced);
        if (markSynced && this.folderHandoffBusy) {
          return { ok: false, error: '正在创建交接基线快照，请稍候' };
        }
        const grantId =
          typeof req?.grantId === 'string' && req.grantId.trim() ? req.grantId.trim() : undefined;
        const { brief, grantsToBaseline } = await this.computeFolderHandoffBrief(grantId);
        // Strictly human-triggered Studio button copy of main-process redacted promptText (NEVER trusts raw renderer text)
        clipboard.writeText(brief.promptText);

        let baselinedCount = 0;
        if (markSynced && grantsToBaseline.length > 0) {
          this.folderHandoffBusy = true;
          try {
            for (const g of grantsToBaseline) {
              const snap = await this.workspaceCoordinator.createSnapshot(g.id, '交接基线');
              this.folderStore.recordSnapshot(g.id, snap.snapshotId, snap.createdAt);
              baselinedCount += 1;
            }
            this.syncFolderRadar();
            await this.folderRadar.refreshNowAsync();
            this.lastRadarRefreshAt = Date.now();
            await this.syncHudInfoToRunningVm();
            this.emitStateUpdate();
          } finally {
            this.folderHandoffBusy = false;
          }
        }
        return {
          ok: true,
          brief,
          baselinedCount,
          payload: this.buildStudioPayload(),
        };
      }

      default:
        return { ok: false, error: `Unknown VM Studio action: "${action}"` };
    }
  }

  private async computeFolderHandoffBrief(grantId?: string): Promise<{
    brief: FolderHandoffBrief;
    grantsToBaseline: SharedFolderGrant[];
  }> {
    if (grantId) {
      const grant = this.requireRwGrant(grantId);
      const snaps = this.timeMachine.listSnapshots(grant.id);
      const targetSnap =
        (grant.lastSnapshotId ? snaps.find((s) => s.snapshotId === grant.lastSnapshotId) : null) ??
        snaps[0] ??
        null;
      if (!targetSnap) {
        throw new Error(`目录「${grant.mountName}」尚未创建 APFS 快照，请先点击「📸 快照」建立基线`);
      }
      const diff = await this.timeMachine.previewDiffAsync(grant.hostPath, targetSnap.snapshotPath);
      const brief = buildFolderHandoffBrief({
        grant,
        diff,
        snapshotPath: targetSnap.snapshotPath,
      });
      return { brief, grantsToBaseline: [grant] };
    }

    const items: FolderHandoffBuildInput[] = [];
    for (const grant of this.folderStore.list()) {
      if (!grant.enabled || grant.mode !== 'rw' || !grant.lastSnapshotId) continue;
      const snaps = this.timeMachine.listSnapshots(grant.id);
      const targetSnap =
        snaps.find((s) => s.snapshotId === grant.lastSnapshotId) ?? snaps[0] ?? null;
      if (!targetSnap) continue;
      const diff = await this.timeMachine.previewDiffAsync(grant.hostPath, targetSnap.snapshotPath);
      const changedCount = diff.added.length + diff.modified.length + diff.deleted.length;
      if (changedCount > 0) {
        items.push({ grant, diff, snapshotPath: targetSnap.snapshotPath });
      }
    }
    if (items.length === 0) {
      throw new Error('当前没有待交接的共享文件夹改动（所有已开启的 RW 目录均与最新快照一致）');
    }
    const brief = buildMultiFolderHandoffBrief(items);
    return { brief, grantsToBaseline: items.map((i) => i.grant) };
  }

  // ---- Wave 4: Unified Semantic Trajectory Timeline, APFS Checkpoints & Synchronized Rewind (ZERO MCP write exposure!) ----

  private buildTimelineWindowPayload(): {
    vmState: VmLifecycleState;
    humanTakeover: boolean;
    guestConnected: boolean;
    recordingEnabled: boolean;
    recordingStatus: VmTrajectoryRecordingStatus;
    treeThumbnailsEnabled: boolean;
    workspaceRevision: number;
    recoveryRequired: boolean;
    recoveryReason: string | null;
    totalSteps: number;
    steps: ReturnType<VmAgentController['getTimelineState']>['recentSteps'];
    checkpoints: VmTimelineCheckpoint[];
    pendingRewind: VmRewindDirective | null;
    liveAction: VmLiveActionState | null;
    processTree: ProcessTreeState;
    explorationPolicy: ExplorationPolicyConfig;
    activeExplorationSlotCount: number;
    explorationSlots: ExplorationSlotPublicView[];
    activeHostCopySession: SanitizedHostCopySessionView | null;
    workspaceFiles: WorkspaceFileShortEntry[];
    activeMultiMergePlan: Omit<MultiNodeMergePlan, 'privateStagingDir'> | null;
    activeMergeStagingSlot: AgentMergeStagingSlotPublicView | null;
    steward: StewardPublicSnapshot | null;
  } {
    const timeline = this.agentController.getTimelineState();
    const counts = this.agentController.getTimelineCounts();
    const guest = this.agentController.getGuestState();
    const workspaceRevision = timeline.workspaceRevision ?? counts.workspaceRevision;
    const processTree = this.buildSanitizedProcessTree();
    const stage7 = this.buildStage7UiSummary();
    return {
      vmState: this.state,
      humanTakeover: this.vmHumanTakeover,
      guestConnected: guest.connected,
      recordingEnabled: timeline.recordingEnabled,
      recordingStatus: timeline.recordingStatus ?? counts.recordingStatus,
      treeThumbnailsEnabled: this.treeThumbnailsEnabled,
      workspaceRevision,
      recoveryRequired: Boolean(timeline.recoveryRequired ?? counts.recoveryRequired),
      recoveryReason: counts.recoveryReason,
      totalSteps: timeline.totalSteps,
      steps: timeline.recentSteps,
      checkpoints: timeline.checkpoints,
      pendingRewind: timeline.pendingRewind ?? null,
      liveAction: this.agentController.getLiveAction(),
      processTree,
      ...stage7,
    };
  }

  /**
   * Non-blocking "标在这里" zero-pause bookmark (Stage 5B #310; strictly host-only, 0 MCP exposure):
   * inserts a lightweight `'marker'` node on the active branch anchored to the nearest `'sealed'`
   * ancestor (`fileBaseNodeId`), without pausing the VM, revoking Agent floor, or stalling I/O.
   */
  private markProcessTreeBookmark(opts?: {
    label?: string;
    note?: string;
    sealOnNextSave?: boolean;
  }) {
    const liveAction = this.agentController.getLiveAction();
    const guest = this.agentController.getGuestState();
    const defaultLabel = liveAction?.label
      ? `标记 · ${sanitizeOverlayText(liveAction.label, 36)}`
      : guest.activeApp
        ? `标记 · ${sanitizeOverlayText(guest.activeApp, 36)}`
        : '阶段书签';
    const cleanLabel =
      typeof opts?.label === 'string' && opts.label.trim()
        ? sanitizeOverlayText(opts.label.trim(), 80)
        : defaultLabel;
    const cleanNote =
      typeof opts?.note === 'string' && opts.note.trim()
        ? sanitizeOverlayText(opts.note.trim(), 240)
        : undefined;
    const node = this.processTree.recordBookmark({
      label: cleanLabel || '阶段书签',
      ...(cleanNote ? { note: cleanNote } : {}),
      seq: this.agentController.getTimelineState().totalSteps,
      sealOnNextSave: opts?.sealOnNextSave !== false,
    });
    this.setVmHandoffNotice(`📍 已标记「${node.label}」（零暂停 · 不中断虚拟机）`, 5_500);
    this.emitStateUpdate();
    return node;
  }

  /**
   * Captures a host-local 320px JPEG desktop thumbnail at checkpoint creation time ONLY (Codex P1-6):
   * decoupled from passive `recordingEnabled`, refuses when `controlOwner !== 'Agent'` or
   * `focusedElement == null`, and NEVER exposed to MCP `getPublicSummary` or JSONL export.
   */
  private async captureHostTreeThumbnailAsync(): Promise<{
    thumbnailBase64?: string;
    privacyRedacted?: boolean;
    thumbnailCapturedAt?: number;
  }> {
    return await captureHostTreeThumbnailWithDeps({
      treeThumbnailsEnabled: () => this.treeThumbnailsEnabled,
      isShuttingDown: () => this.shuttingDown,
      isVmRunning: () => Boolean(this.vmProc && this.state === 'running'),
      isGuestScreenReady: () => {
        const guest = this.agentController.getGuestState();
        return Boolean(guest.connected && guest.permissions.screenRecording);
      },
      getSeatInstanceId: () => this.agentController.getFloorSnapshot().seatInstanceId,
      getWorkspaceRevision: () => this.agentController.getTimelineState().workspaceRevision,
      getControlOwner: () => this.agentController.getFloorSnapshot().state,
      getFloorEpoch: () => this.agentController.getFloorSnapshot().epoch,
      getThumbnailGeneration: () => this.thumbnailToggleGeneration,
      getActiveApp: () => this.agentController.getGuestState().activeApp,
      observeGuestScreenshot: () =>
        this.sendVmRpc(
          'vm.guest_rpc',
          {
            method: 'guest.observe',
            params: { want: ['screenshot', 'focused'], maxWidth: 320 },
            timeoutMs: 2_500,
          },
          5_000,
        ),
      shouldRedact: (obs, activeApp) => shouldRedactCheckpointThumbnail(obs, activeApp),
    });
  }

  /**
   * Opens or focuses the standalone floating `modal-panel` Operation Timeline & Rewind window
   * (`NSModalPanelWindowLevel = 8` strictly above docked `GlassPanel` level 4, Wave 4 #271).
   */
  async openTimelineWindow(): Promise<void> {
    this.installIpcHandlers();

    if (this.timelineWindow && !this.timelineWindow.isDestroyed()) {
      if (this.timelineWindow.isMinimized()) this.timelineWindow.restore();
      this.timelineWindow.setAlwaysOnTop(true, 'modal-panel');
      this.timelineWindow.show();
      this.timelineWindow.focus();
      this.timelineWindow.moveTop();
      this.emitStateUpdate();
      return;
    }

    let winWidth = 920;
    let winHeight = 680;
    let winX: number | undefined;
    let winY: number | undefined;
    try {
      const display =
        screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) ?? screen.getPrimaryDisplay();
      const wa = display.workArea;
      winWidth = Math.min(920, Math.max(720, wa.width - 60));
      winHeight = Math.min(680, Math.max(520, wa.height - 60));
      winX = wa.x + Math.round((wa.width - winWidth) / 2);
      winY = wa.y + Math.round((wa.height - winHeight) / 2);
    } catch {}

    const win = new BrowserWindow({
      width: winWidth,
      height: winHeight,
      ...(winX !== undefined && winY !== undefined ? { x: winX, y: winY } : {}),
      minWidth: 720,
      minHeight: 520,
      title: 'BatonPass · 操作时间轴与同步倒带',
      backgroundColor: '#0b1222',
      show: false,
      webPreferences: {
        preload: preloadPath('timeline-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    this.timelineWindow = win;
    win.setAlwaysOnTop(true, 'modal-panel');
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (ev, url) => {
      if (!url.startsWith(`${BATONPASS_UI_ORIGIN}/timeline.html`)) {
        ev.preventDefault();
      }
    });
    win.webContents.on('will-redirect', (ev, url) => {
      if (!url.startsWith(`${BATONPASS_UI_ORIGIN}/timeline.html`)) {
        ev.preventDefault();
      }
    });
    win.on('closed', () => {
      if (this.timelineWindow === win) {
        this.timelineWindow = null;
      }
    });

    await win.loadURL(`${BATONPASS_UI_ORIGIN}/timeline.html`);
    if (!win.isDestroyed()) {
      win.setAlwaysOnTop(true, 'modal-panel');
      win.show();
      win.focus();
      win.moveTop();
      try {
        win.webContents.send('batonpass:timeline:state', this.buildTimelineWindowPayload());
      } catch {}
    }
  }

  private async handleTimelineInvoke(
    req: Record<string, unknown> | null,
  ): Promise<Record<string, unknown>> {
    const action = typeof req?.action === 'string' ? req.action : '';
    switch (action) {
      case 'get_state':
      case 'refresh':
        return { ok: true, payload: this.buildTimelineWindowPayload() };

      case 'create_checkpoint': {
        const label =
          typeof req?.label === 'string' && req.label.trim()
            ? req.label.trim().slice(0, 64)
            : '手动检查点';
        const checkpoint = await this.captureTimelineCheckpoint('manual', label);
        return { ok: true, checkpoint, payload: this.buildTimelineWindowPayload() };
      }

      case 'set_recording': {
        const status = await this.setTrajectoryRecording(Boolean(req?.enabled));
        return { ok: true, recordingStatus: status, payload: this.buildTimelineWindowPayload() };
      }

      case 'set_tree_thumbnails': {
        this.treeThumbnailsEnabled = Boolean(req?.enabled);
        this.thumbnailToggleGeneration += 1;
        this.emitStateUpdate();
        return {
          ok: true,
          treeThumbnailsEnabled: this.treeThumbnailsEnabled,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'rewind': {
        if (typeof req?.checkpointId !== 'string' || !req.checkpointId.trim()) {
          return { ok: false, error: 'Missing checkpointId' };
        }
        const instruction =
          typeof req?.instruction === 'string' && req.instruction.trim()
            ? req.instruction.trim().slice(0, 200)
            : undefined;
        const res = await this.rewindToCheckpoint(req.checkpointId.trim(), instruction);
        return {
          ok: true,
          directive: res.directive,
          restoredMountNames: res.restoredMountNames,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'acknowledge_recovery': {
        await this.acknowledgeWorkspaceRecovery(
          typeof req?.reason === 'string' ? req.reason.slice(0, 200) : undefined,
        );
        return { ok: true, payload: this.buildTimelineWindowPayload() };
      }

      case 'export_jsonl': {
        return await this.exportTrajectoryJsonlWithDialog(this.timelineWindow ?? undefined);
      }

      case 'mark_here': {
        const node = this.markProcessTreeBookmark({
          ...(typeof req?.label === 'string' ? { label: req.label.slice(0, 80) } : {}),
          ...(typeof req?.note === 'string' ? { note: req.note.slice(0, 240) } : {}),
          ...(typeof req?.sealOnNextSave === 'boolean'
            ? { sealOnNextSave: req.sealOnNextSave }
            : {}),
        });
        return { ok: true, node, payload: this.buildTimelineWindowPayload() };
      }

      case 'select_view_node': {
        const nodeId =
          typeof req?.nodeId === 'string' && req.nodeId.trim() ? req.nodeId.trim() : null;
        const positions = this.processTree.setViewNode(nodeId);
        this.emitStateUpdate();
        return { ok: true, positions, payload: this.buildTimelineWindowPayload() };
      }

      case 'fork_and_switch': {
        if (typeof req?.nodeId !== 'string' || !req.nodeId.trim()) {
          return { ok: false, error: 'Missing nodeId' };
        }
        const label =
          typeof req?.label === 'string' && req.label.trim()
            ? req.label.trim().slice(0, 80)
            : undefined;
        const instruction =
          typeof req?.instruction === 'string' && req.instruction.trim()
            ? req.instruction.trim().slice(0, 200)
            : undefined;
        const returnToDesktop = Boolean(req?.returnToDesktop);
        const result = await this.runProcessTreeBranchTransition({
          mode: 'fork_and_switch',
          nodeId: req.nodeId.trim(),
          ...(label ? { label } : {}),
          ...(instruction ? { instruction } : {}),
          returnToDesktop,
        });
        return {
          ok: true,
          branch: result.branch,
          activeNode: result.activeNode,
          previousBranchLabel: result.previousBranchLabel,
          autoSavedPreviousBranch: result.autoSavedPreviousBranch,
          restoredMountNames: result.restoredMountNames,
          skippedMountNames: result.skippedMountNames,
          positions: result.positions,
          ...(result.directive ? { directive: result.directive } : {}),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'switch_branch': {
        if (typeof req?.branchId !== 'string' || !req.branchId.trim()) {
          return { ok: false, error: 'Missing branchId' };
        }
        const nodeId =
          typeof req?.nodeId === 'string' && req.nodeId.trim() ? req.nodeId.trim() : undefined;
        const instruction =
          typeof req?.instruction === 'string' && req.instruction.trim()
            ? req.instruction.trim().slice(0, 200)
            : undefined;
        const returnToDesktop = Boolean(req?.returnToDesktop);
        const result = await this.runProcessTreeBranchTransition({
          mode: 'switch_branch',
          branchId: req.branchId.trim(),
          ...(nodeId ? { nodeId } : {}),
          ...(instruction ? { instruction } : {}),
          returnToDesktop,
        });
        return {
          ok: true,
          branch: result.branch,
          activeNode: result.activeNode,
          previousBranchLabel: result.previousBranchLabel,
          autoSavedPreviousBranch: result.autoSavedPreviousBranch,
          restoredMountNames: result.restoredMountNames,
          skippedMountNames: result.skippedMountNames,
          positions: result.positions,
          ...(result.directive ? { directive: result.directive } : {}),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'fork_branch': {
        if (typeof req?.nodeId !== 'string' || !req.nodeId.trim()) {
          return { ok: false, error: 'Missing nodeId' };
        }
        const label =
          typeof req?.label === 'string' && req.label.trim()
            ? req.label.trim().slice(0, 80)
            : undefined;
        const forked = await this.workspaceCoordinator.runExclusive(() =>
          this.processTree.forkBranchFromNode({
            nodeId: (req.nodeId as string).trim(),
            ...(label ? { label } : {}),
            timeMachine: this.timeMachine,
            resolveGrant: (id) => this.folderStore.get(id),
          }),
        );
        // Strictly strip host-internal `draftPath` before returning over IPC (0 hostPath/draftRootPath leak!)
        const materializedFolders = forked.materializedFolders.map((f) => ({
          grantId: f.grantId,
          mountName: f.mountName,
          guestPath: f.guestPath,
          snapshotId: f.snapshotId,
          fileCount: f.fileCount,
          method: f.method,
        }));
        this.setVmHandoffNotice(
          `🌿 已创建独立候选分支「${forked.branch.label}」（独立副本 · 原件未改）`,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          branch: forked.branch,
          rootNode: forked.rootNode,
          materializedFolders,
          positions: forked.positions,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'compare_nodes': {
        if (typeof req?.nodeId !== 'string' || !req.nodeId.trim()) {
          return { ok: false, error: 'Missing nodeId' };
        }
        const fromNodeId = req.nodeId.trim();
        const rawTarget =
          typeof req?.targetNodeId === 'string' && req.targetNodeId.trim()
            ? req.targetNodeId.trim()
            : 'live';
        const diff: ProcessTreeBranchDiffSummary =
          rawTarget === 'live'
            ? await this.processTree.compareNodeWithLiveAsync({
                nodeId: fromNodeId,
                timeMachine: this.timeMachine,
                resolveGrant: (id) => this.folderStore.get(id),
                resolveExtraSnapshotDir: (_grantId, snapshotId, slotId) =>
                  this.explorationSlots.findSealedCheckpointDir(snapshotId, slotId),
              })
            : await this.processTree.compareNodesAsync({
                fromNodeId,
                toNodeId: rawTarget,
                timeMachine: this.timeMachine,
                resolveExtraSnapshotDir: (_grantId, snapshotId, slotId) =>
                  this.explorationSlots.findSealedCheckpointDir(snapshotId, slotId),
              });
        return { ok: true, diff };
      }

      case 'toggle_star': {
        if (typeof req?.nodeId !== 'string' || !req.nodeId.trim()) {
          return { ok: false, error: 'Missing nodeId' };
        }
        const node = this.processTree.toggleStar(req.nodeId.trim());
        this.emitStateUpdate();
        return { ok: true, node, payload: this.buildTimelineWindowPayload() };
      }

      case 'toggle_reject': {
        if (typeof req?.nodeId !== 'string' || !req.nodeId.trim()) {
          return { ok: false, error: 'Missing nodeId' };
        }
        const node = this.processTree.toggleReject(req.nodeId.trim());
        this.emitStateUpdate();
        return { ok: true, node, payload: this.buildTimelineWindowPayload() };
      }

      case 'takeover_live': {
        await this.takeoverVm();
        this.forceRaiseDockedVmIfVisible();
        return { ok: true, payload: this.buildTimelineWindowPayload() };
      }

      // ---- Stage 7 (#367): Unified Process Tree Inline Collaboration & Multi-Harness Exploration ----

      case 'list_workspace_files': {
        const workspaceFiles = this.getWorkspaceFilesSnapshot(true);
        return { ok: true, workspaceFiles, payload: this.buildTimelineWindowPayload() };
      }

      case 'open_delivery_drawer': {
        await this.openCollabDeskWindow();
        return { ok: true };
      }

      case 'tree_host_edit_start': {
        const resolved = this.resolveWorkspaceFileFromRequest(req, false);
        const createRes = await this.collabLandingService.handleInvoke({
          action: 'm1_create_host_copy',
          sourceFilePath: resolved.hostFilePath,
          ...(typeof req?.targetLabel === 'string' && req.targetLabel.trim()
            ? { targetLabel: req.targetLabel.trim().slice(0, 80) }
            : { targetLabel: resolved.fileName }),
          ...(typeof req?.scopeSummary === 'string' && req.scopeSummary.trim()
            ? { scopeSummary: req.scopeSummary.trim().slice(0, 120) }
            : { scopeSummary: '仅当前过程树节点' }),
          branchId: this.processTree.getPositions().liveBranchId,
        });
        if (!createRes.ok) {
          return {
            ok: false,
            error: String(createRes.error ?? '创建宿主副本失败'),
            code: createRes.code,
          };
        }
        const sessionRec = createRes.session as Parameters<typeof sanitizeHostCopySessionForUi>[0];
        let openedInHostApp = false;
        if (req?.openInHostApp !== false) {
          const openRes = await this.collabLandingService.handleInvoke({
            action: 'm1_open_host_copy',
            sessionId: sessionRec.sessionId,
          });
          openedInHostApp = Boolean(openRes.ok);
        }
        this.setVmHandoffNotice(
          `✏️ 已创建宿主私有副本「${resolved.fileName}」（虚拟机后台工作不中断）`,
          6_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          session: sanitizeHostCopySessionForUi(sessionRec),
          openedInHostApp,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_host_edit_open': {
        const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
        if (!sessionId) return { ok: false, error: 'Missing sessionId' };
        const res = await this.collabLandingService.handleInvoke({
          action: 'm1_open_host_copy',
          sessionId,
          useDemoTrialCopy: req?.useDemoTrialCopy === true,
        });
        if (!res.ok) return { ok: false, error: String(res.error ?? '打开副本失败'), code: res.code };
        return {
          ok: true,
          opened: true,
          session: this.collabLandingService.getActiveHostCopySessionPublic(),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_host_edit_demo_copy': {
        const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
        if (!sessionId) return { ok: false, error: 'Missing sessionId' };
        const res = await this.collabLandingService.handleInvoke({
          action: 'm1_create_demo_trial_copy',
          sessionId,
        });
        if (!res.ok) return { ok: false, error: String(res.error ?? '创建试用副本失败'), code: res.code };
        this.emitStateUpdate();
        return {
          ok: true,
          autoPromoted: false,
          session: this.collabLandingService.getActiveHostCopySessionPublic(),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_host_edit_preview': {
        const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
        if (!sessionId) return { ok: false, error: 'Missing sessionId' };
        const res = await this.collabLandingService.handleInvoke({
          action: 'm1_preview_handback',
          sessionId,
          ...(typeof req?.templateId === 'string' ? { templateId: req.templateId } : {}),
        });
        if (!res.ok) return { ok: false, error: String(res.error ?? '预览交还差异失败'), code: res.code };
        return {
          ok: true,
          preview: stripHostSecretsForGuest(
            this.stripExtraHostPathsForUi(res.preview),
          ),
          session: this.collabLandingService.getActiveHostCopySessionPublic(),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_host_edit_commit': {
        const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
        if (!sessionId) return { ok: false, error: 'Missing sessionId' };
        const res = await this.collabLandingService.handleInvoke({
          action: 'm1_commit_handback',
          sessionId,
          ...(typeof req?.reason === 'string' && req.reason.trim()
            ? { reason: req.reason.trim().slice(0, 200) }
            : {}),
          ...(req?.forceOverwriteAfterConflictReview === true
            ? { forceOverwriteAfterConflictReview: true }
            : {}),
          ...(typeof req?.templateId === 'string' ? { templateId: req.templateId } : {}),
        });
        if (!res.ok) return { ok: false, error: String(res.error ?? '交还写回失败'), code: res.code };
        this.invalidateWorkspaceFilesCache();
        this.setVmHandoffNotice('✅ 宿主副本修改已核验交还并记录到过程树', 6_000);
        this.emitStateUpdate();
        return {
          ok: true,
          result: stripHostSecretsForGuest(this.stripExtraHostPathsForUi(res.result)),
          ...(res.treeNode ? { treeNode: res.treeNode } : {}),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_host_edit_discard': {
        const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
        if (!sessionId) return { ok: false, error: 'Missing sessionId' };
        const res = await this.collabLandingService.handleInvoke({
          action: 'm1_discard_host_copy',
          sessionId,
        });
        if (!res.ok) return { ok: false, error: String(res.error ?? '放弃副本失败'), code: res.code };
        this.emitStateUpdate();
        return {
          ok: true,
          session: this.collabLandingService.getActiveHostCopySessionPublic(),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_create_file_candidate': {
        const premise = typeof req?.premise === 'string' ? req.premise.trim().slice(0, 240) : '';
        if (!premise) return { ok: false, error: '请填写候选分支的探索前提（premise）' };
        if (req?.mode === 'directory_slot') {
          const created = await this.createExplorationSlotFlow({
            ...(typeof req?.nodeId === 'string' && req.nodeId.trim()
              ? { baseNodeId: req.nodeId.trim() }
              : {}),
            ...(typeof req?.grantId === 'string' && req.grantId.trim()
              ? { sourceGrantId: req.grantId.trim() }
              : {}),
            premise,
            ...(typeof req?.candidateLabel === 'string' && req.candidateLabel.trim()
              ? { label: req.candidateLabel.trim().slice(0, 80) }
              : {}),
            initiatedBy: 'host_user',
          });
          return {
            ok: true,
            mode: 'directory_slot',
            slot: created.slot,
            branch: created.branch,
            rootNode: created.rootNode,
            payload: this.buildTimelineWindowPayload(),
          };
        }
        const resolved = this.resolveWorkspaceFileFromRequest(req, true);
        const res = await this.collabLandingService.handleInvoke({
          action: 'm2_create_candidate',
          sourceFilePath: resolved.hostFilePath,
          declaredPremise: premise,
          ...(typeof req?.candidateLabel === 'string' && req.candidateLabel.trim()
            ? { candidateLabel: req.candidateLabel.trim().slice(0, 80) }
            : {}),
          ...(typeof req?.nodeId === 'string' && req.nodeId.trim()
            ? { baseNodeId: req.nodeId.trim() }
            : {}),
        });
        if (!res.ok) return { ok: false, error: String(res.error ?? '创建单文件候选失败'), code: res.code };
        this.invalidateWorkspaceFilesCache();
        this.setVmHandoffNotice('🌿 已创建同目录单文件候选并挂载至过程树', 6_000);
        this.emitStateUpdate();
        return {
          ok: true,
          mode: 'single_file',
          candidate: stripHostSecretsForGuest(this.stripExtraHostPathsForUi(res.candidate)),
          ...(res.treeBranch ? { treeBranch: res.treeBranch } : {}),
          ...(res.treeNode ? { treeNode: res.treeNode } : {}),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_set_exploration_policy': {
        const patch: Partial<ExplorationPolicyConfig> = {};
        if (typeof req?.enabled === 'boolean') patch.enabled = req.enabled;
        if (typeof req?.maxConcurrentSlots === 'number' && Number.isFinite(req.maxConcurrentSlots)) {
          patch.maxConcurrentSlots = Math.floor(req.maxConcurrentSlots);
        }
        if (typeof req?.maxBranchesPerTask === 'number' && Number.isFinite(req.maxBranchesPerTask)) {
          patch.maxBranchesPerTask = Math.floor(req.maxBranchesPerTask);
        }
        if (typeof req?.defaultSlotTtlMs === 'number' && Number.isFinite(req.defaultSlotTtlMs)) {
          patch.defaultSlotTtlMs = Math.floor(req.defaultSlotTtlMs);
        }
        if (typeof req?.allowMultiHarnessParallel === 'boolean') {
          patch.allowMultiHarnessParallel = req.allowMultiHarnessParallel;
        }
        const policy = this.explorationSlots.setPolicy(patch);
        this.emitStateUpdate();
        return { ok: true, policy, payload: this.buildTimelineWindowPayload() };
      }

      case 'tree_create_explore_slot': {
        const premise = typeof req?.premise === 'string' ? req.premise.trim().slice(0, 240) : '';
        if (!premise) return { ok: false, error: '请填写探索前提（premise）' };
        const harnessLabel =
          typeof req?.harnessLabel === 'string' && req.harnessLabel.trim()
            ? req.harnessLabel.trim().slice(0, 48)
            : undefined;
        const created = await this.createExplorationSlotFlow({
          ...(typeof req?.baseNodeId === 'string' && req.baseNodeId.trim()
            ? { baseNodeId: req.baseNodeId.trim() }
            : typeof req?.nodeId === 'string' && req.nodeId.trim()
              ? { baseNodeId: req.nodeId.trim() }
              : {}),
          premise,
          ...(typeof req?.label === 'string' && req.label.trim()
            ? { label: req.label.trim().slice(0, 80) }
            : {}),
          ...(typeof req?.grantId === 'string' && req.grantId.trim()
            ? { sourceGrantId: req.grantId.trim() }
            : {}),
          ...(harnessLabel
            ? {
                assignedHarness: {
                  agentId: `ui_${harnessLabel.toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`,
                  harness: harnessLabel,
                  label: harnessLabel,
                },
              }
            : {}),
          initiatedBy: 'host_user',
        });
        return {
          ok: true,
          slot: created.slot,
          branch: created.branch,
          rootNode: created.rootNode,
          policy: this.explorationSlots.getPolicy(),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_release_explore_slot': {
        const slotId = typeof req?.slotId === 'string' ? req.slotId.trim() : '';
        if (!slotId) return { ok: false, error: 'Missing slotId' };
        const released = await this.releaseExplorationSlotFlow({
          slotId,
          ...(typeof req?.reason === 'string' ? { reason: req.reason.slice(0, 200) } : {}),
          ...(typeof req?.sealLabel === 'string' ? { sealLabel: req.sealLabel.slice(0, 80) } : {}),
          ...(typeof req?.sealCheckpoint === 'boolean'
            ? { sealCheckpoint: req.sealCheckpoint }
            : {}),
        });
        return {
          ok: true,
          slot: released.slot,
          ...(released.sealedNodeId ? { sealedNodeId: released.sealedNodeId } : {}),
          ...(released.prunedBranchId ? { prunedBranchId: released.prunedBranchId } : {}),
          ...(released.sealError ? { sealError: released.sealError, sealFailed: true } : {}),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_list_slots': {
        try {
          this.explorationSlots.expireStaleSlots();
        } catch {}
        const slots = this.explorationSlots.listSlots({
          ...(typeof req?.status === 'string' && req.status !== 'all'
            ? { status: req.status as ExplorationSlotPublicView['status'] }
            : {}),
          ...(req?.includeReleased === true ? { includeInactive: true } : {}),
        });
        return {
          ok: true,
          slots,
          policy: this.explorationSlots.getPolicy(),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_plan_multi_merge':
      case 'tree_toggle_merge_file':
      case 'tree_resolve_merge_conflict':
      case 'tree_commit_multi_merge':
      case 'tree_open_agent_merge_slot':
      case 'tree_promote_merge_to_agent':
      case 'tree_send_merge_brief_to_guest':
      case 'tree_verify_agent_merge_slot':
      case 'tree_cancel_multi_merge': {
        return await this.handleTimelineMultiMergeAction(action, req);
      }

      // ---- Stage 7.1 (#385): Node Quick-Edit, Safe Delete, Branch Pruning & Redundant Baseline Cleanup ----

      case 'update_node_metadata': {
        const nodeId = typeof req?.nodeId === 'string' ? req.nodeId.trim() : '';
        if (!nodeId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'Missing nodeId' };
        }
        const patch: { label?: string; note?: string | null } = {};
        if (typeof req?.label === 'string') {
          patch.label = req.label.slice(0, 80);
        }
        if (typeof req?.note === 'string') {
          patch.note = req.note.slice(0, 240);
        } else if (req?.note === null) {
          patch.note = null;
        }
        const node = this.processTree.updateNodeMetadata(nodeId, patch);
        this.emitStateUpdate();
        return { ok: true, node, payload: this.buildTimelineWindowPayload() };
      }

      case 'update_branch_metadata': {
        const branchId = typeof req?.branchId === 'string' ? req.branchId.trim() : '';
        if (!branchId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'Missing branchId' };
        }
        const patch: { premise?: string | null; rejectedReason?: string | null } = {};
        if (typeof req?.premise === 'string') {
          patch.premise = req.premise.slice(0, 240);
        } else if (req?.premise === null) {
          patch.premise = null;
        }
        if (typeof req?.rejectedReason === 'string') {
          patch.rejectedReason = req.rejectedReason.slice(0, 240);
        } else if (req?.rejectedReason === null) {
          patch.rejectedReason = null;
        }
        const branch = this.processTree.updateBranchMetadata(branchId, patch);
        this.emitStateUpdate();
        return { ok: true, branch, payload: this.buildTimelineWindowPayload() };
      }

      case 'delete_node': {
        const nodeId = typeof req?.nodeId === 'string' ? req.nodeId.trim() : '';
        if (!nodeId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'Missing nodeId' };
        }
        if (this.workspaceCoordinator.isRecoveryRequired()) {
          return {
            ok: false,
            code: 'RECOVERY_REQUIRED',
            error: '当前处于工作区恢复锁定状态，请先完成恢复确认后再删除节点',
          };
        }
        const { protectedNodeIds } = this.collectActiveProtectedTreeIds();
        const result = this.processTree.deleteNode(nodeId, { protectedNodeIds });
        this.setVmHandoffNotice(
          result.reparentedChildIds.length > 0
            ? `🗑 已安全删除节点，${result.reparentedChildIds.length} 个子节点已自动重接`
            : '🗑 已安全删除过程树节点',
          5_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          deletedNodeId: result.deletedNodeId,
          reparentedChildIds: result.reparentedChildIds,
          positions: result.positions,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'prune_branch': {
        const branchId = typeof req?.branchId === 'string' ? req.branchId.trim() : '';
        if (!branchId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'Missing branchId' };
        }
        if (this.workspaceCoordinator.isRecoveryRequired()) {
          return {
            ok: false,
            code: 'RECOVERY_REQUIRED',
            error: '当前处于工作区恢复锁定状态，请先完成恢复确认后再剪除分支',
          };
        }
        const { protectedBranchIds, protectedNodeIds } = this.collectActiveProtectedTreeIds();
        const result = this.processTree.pruneBranch(branchId, {
          protectedBranchIds,
          protectedNodeIds,
        });
        this.setVmHandoffNotice(
          `✂️ 已剪除废弃分支（清理 ${result.deletedNodeIds.length} 个节点）`,
          5_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          prunedBranchId: result.prunedBranchId,
          deletedNodeIds: result.deletedNodeIds,
          positions: result.positions,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'cleanup_boot_baselines': {
        if (this.workspaceCoordinator.isRecoveryRequired()) {
          return {
            ok: false,
            code: 'RECOVERY_REQUIRED',
            error: '当前处于工作区恢复锁定状态，请先完成恢复确认后再清理基线',
          };
        }
        const { protectedNodeIds } = this.collectActiveProtectedTreeIds();
        const result = this.processTree.cleanupRedundantBootBaselines({ protectedNodeIds });
        this.setVmHandoffNotice(
          result.deletedNodeIds.length > 0
            ? `🧹 已清理 ${result.deletedNodeIds.length} 个冗余旧基线节点`
            : '🧹 当前没有需要清理的冗余旧基线节点',
          5_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          deletedNodeIds: result.deletedNodeIds,
          keptBaselineIds: result.keptBaselineIds,
          positions: result.positions,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      // ---- Stage 8A (#406): Tree Steward (S0 Policy/Task Scope, Codex §4 Impact & Revision, S1 Channel A) ----

      case 'steward_update_policy': {
        const rawPatch =
          req?.patch && typeof req.patch === 'object' && !Array.isArray(req.patch)
            ? (req.patch as UpdateStewardPolicyInput)
            : ({} as UpdateStewardPolicyInput);
        const policy = this.stewardHost.updatePolicy(rawPatch);
        this.emitStateUpdate();
        return {
          ok: true,
          policy,
          steward: this.stewardHost.getPublicSnapshot(this.activeMultiMergePlan?.mergeId ?? undefined),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_set_api_key': {
        const apiKey = typeof req?.apiKey === 'string' ? req.apiKey : '';
        const res = await this.stewardHost.setApiKey(apiKey);
        this.setVmHandoffNotice('🔐 通道 A API Key 已通过系统安全存储加密保存', 5_000);
        this.emitStateUpdate();
        return {
          ok: true,
          ...res,
          steward: this.stewardHost.getPublicSnapshot(this.activeMultiMergePlan?.mergeId ?? undefined),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_delete_api_key': {
        const res = await this.stewardHost.deleteApiKey();
        this.setVmHandoffNotice('🧹 已清除通道 A 加密保存的 API Key', 5_000);
        this.emitStateUpdate();
        return {
          ok: true,
          ...res,
          steward: this.stewardHost.getPublicSnapshot(this.activeMultiMergePlan?.mergeId ?? undefined),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_authorize_task_scope': {
        const enabledRw = this.folderStore.list().find((g) => g.enabled && g.mode === 'rw');
        const grantId =
          typeof req?.grantId === 'string' && req.grantId.trim()
            ? req.grantId.trim()
            : enabledRw?.id ?? '';
        const baseNodeId =
          typeof req?.baseNodeId === 'string' && req.baseNodeId.trim()
            ? req.baseNodeId.trim()
            : this.processTree.getPositions().liveHeadNodeId ?? '';
        if (!grantId) {
          return { ok: false, code: 'GRANT_NOT_FOUND', error: '请先授权至少一个读写共享目录' };
        }
        if (!baseNodeId) {
          return { ok: false, code: 'NODE_NOT_FOUND', error: '当前过程树尚无可用基线节点' };
        }
        const taskId =
          typeof req?.taskId === 'string' && req.taskId.trim()
            ? req.taskId.trim().slice(0, 80)
            : `task_${Date.now()}`;
        const allowedHarnesses = Array.isArray(req?.allowedHarnesses)
          ? req.allowedHarnesses.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
          : undefined;
        const scope = this.stewardHost.authorizeTaskScope({
          taskId,
          grantId,
          baseNodeId,
          ...(allowedHarnesses ? { allowedHarnesses } : {}),
          ...(typeof req?.maxSlots === 'number' && Number.isFinite(req.maxSlots)
            ? { maxSlots: Math.floor(req.maxSlots) }
            : {}),
          ...(typeof req?.maxBranches === 'number' && Number.isFinite(req.maxBranches)
            ? { maxBranches: Math.floor(req.maxBranches) }
            : {}),
          ...(typeof req?.allowExternalLlm === 'boolean'
            ? { allowExternalLlm: req.allowExternalLlm }
            : {}),
          ...(typeof req?.ttlMs === 'number' && Number.isFinite(req.ttlMs)
            ? { ttlMs: Math.floor(req.ttlMs) }
            : {}),
        });
        this.setVmHandoffNotice(`✅ 已授权单次任务探索范围（${scope.taskId}）`, 5_000);
        this.emitStateUpdate();
        return {
          ok: true,
          scope,
          steward: this.stewardHost.getPublicSnapshot(this.activeMultiMergePlan?.mergeId ?? undefined),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_revoke_task_scope': {
        const scopeId = typeof req?.scopeId === 'string' ? req.scopeId.trim() : '';
        if (!scopeId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'Missing scopeId' };
        }
        const reason =
          typeof req?.reason === 'string' && req.reason.trim()
            ? req.reason.trim().slice(0, 200)
            : 'manual_revoke';
        const scope = this.stewardHost.revokeTaskScope(scopeId, reason);
        this.setVmHandoffNotice('🛑 已撤销单次任务探索范围授权', 5_000);
        this.emitStateUpdate();
        return {
          ok: true,
          scope,
          steward: this.stewardHost.getPublicSnapshot(this.activeMultiMergePlan?.mergeId ?? undefined),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_analyze_impact': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'Missing mergeId' };
        }
        const analyzed = this.stewardHost.analyzeMergeImpact(mergeId);
        return {
          ok: true,
          impactMap: stripHostSecretsForGuest(analyzed.impactMap),
          revisions: analyzed.revisions,
          ...(analyzed.deltaBrief ? { deltaBrief: stripHostSecretsForGuest(analyzed.deltaBrief) } : {}),
          steward: this.stewardHost.getPublicSnapshot(mergeId),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_apply_revision': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        const constraintText =
          typeof req?.constraintText === 'string' ? req.constraintText.trim().slice(0, 400) : '';
        if (!mergeId || !constraintText) {
          return { ok: false, code: 'INVALID_INPUT', error: 'mergeId and constraintText are required' };
        }
        const revised = this.stewardHost.applyHumanRevision({
          mergeId,
          constraintText,
          ...(typeof req?.targetImpactId === 'string' && req.targetImpactId.trim()
            ? { targetImpactId: req.targetImpactId.trim() }
            : {}),
          ...(typeof req?.targetRelativePath === 'string' && req.targetRelativePath.trim()
            ? { targetRelativePath: req.targetRelativePath.trim() }
            : {}),
          ...(typeof req?.targetReplacementText === 'string'
            ? { targetReplacementText: req.targetReplacementText.slice(0, 600) }
            : {}),
        });
        this.refreshActiveMultiMergeState(mergeId);
        this.setVmHandoffNotice(
          `⚡ 已记录盘中约束修订并重算波及项（旧确认令牌已作废，待核验 ${revised.impactMap.summary.needsReview + revised.impactMap.summary.contradiction} 处）`,
          7_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          revision: revised.revision,
          revisions: revised.revisions,
          impactMap: stripHostSecretsForGuest(revised.impactMap),
          deltaBrief: stripHostSecretsForGuest(revised.deltaBrief),
          plan: revised.plan,
          appliedInlineToOutput: revised.appliedInlineToOutput,
          steward: this.stewardHost.getPublicSnapshot(mergeId),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_build_outbound_manifest': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'Missing mergeId' };
        }
        const userExcludedPaths = Array.isArray(req?.userExcludedPaths)
          ? req.userExcludedPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : undefined;
        const manifest = this.stewardHost.buildOutboundManifest(mergeId, userExcludedPaths);
        return {
          ok: true,
          manifest: stripHostSecretsForGuest(manifest),
          steward: this.stewardHost.getPublicSnapshot(mergeId),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_run_channel_a': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'Missing mergeId' };
        }
        const userExcludedPaths = Array.isArray(req?.userExcludedPaths)
          ? req.userExcludedPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : undefined;
        const result = await this.stewardHost.runChannelAFusion({
          mergeId,
          ...(userExcludedPaths ? { userExcludedPaths } : {}),
          ...(req?.externalConsentConfirmed === true ? { externalConsentConfirmed: true } : {}),
        });
        this.refreshActiveMultiMergeState(mergeId);
        this.setVmHandoffNotice(
          result.run.status === 'ready_for_confirm'
            ? `🚀 通道 A 融合与独立核验完成（已冻结不可变候选，请在预览中确认合入主线）`
            : `⚠️ 通道 A 融合已结束（状态：${result.run.status}），请查看波及面板与差异后再决定`,
          8_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          run: stripHostSecretsForGuest(result.run),
          manifest: stripHostSecretsForGuest(result.manifest),
          plan: result.plan,
          slot: stripHostSecretsForGuest(result.slot),
          impactMap: stripHostSecretsForGuest(result.impactMap),
          steward: this.stewardHost.getPublicSnapshot(mergeId),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'steward_cancel_run': {
        const runId = typeof req?.runId === 'string' && req.runId.trim() ? req.runId.trim() : undefined;
        const cancelled = this.stewardHost.cancelActiveRun(runId, 'cancelled_by_user');
        this.setVmHandoffNotice(
          cancelled.cancelledRunIds.length > 0
            ? '⏹ 已中止活跃的通道 A 融合任务'
            : '当前没有运行中的通道 A 任务',
          4_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          ...cancelled,
          steward: this.stewardHost.getPublicSnapshot(this.activeMultiMergePlan?.mergeId ?? undefined),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      default:
        return { ok: false, error: `Unknown Timeline action: "${action}"` };
    }
  }

  /**
   * Collects all Process Tree node & branch IDs actively referenced by open exploration slots or
   * in-progress multi-node merge plans so `delete_node` / `prune_branch` / `cleanup_boot_baselines`
   * fail closed rather than breaking an active slot or merge.
   */
  private collectActiveProtectedTreeIds(): {
    protectedNodeIds: Set<string>;
    protectedBranchIds: Set<string>;
  } {
    const protectedNodeIds = new Set<string>();
    const protectedBranchIds = new Set<string>();
    const activeSlotIds = new Set<string>();

    try {
      const slots = this.explorationSlots.listSlots({ includeInactive: false });
      for (const slot of slots) {
        if (slot.status === 'active' || slot.status === 'sealed') {
          activeSlotIds.add(slot.slotId);
          if (slot.baseNodeId) protectedNodeIds.add(slot.baseNodeId);
          if (slot.branchId) protectedBranchIds.add(slot.branchId);
        }
      }
    } catch {}

    try {
      const plans = this.multiNodeMerge.listPlans();
      for (const plan of plans) {
        if (plan.status === 'committed' || plan.status === 'cancelled') continue;
        if (plan.baseNodeId) protectedNodeIds.add(plan.baseNodeId);
        if (plan.targetHeadNodeId) protectedNodeIds.add(plan.targetHeadNodeId);
        if (plan.targetBranchId) protectedBranchIds.add(plan.targetBranchId);
        if (plan.agentMergeSlot?.slotId) activeSlotIds.add(plan.agentMergeSlot.slotId);
        for (const ref of plan.selectedNodes) {
          if (ref.nodeId) protectedNodeIds.add(ref.nodeId);
          if (ref.branchId) protectedBranchIds.add(ref.branchId);
        }
      }
    } catch {}

    if (activeSlotIds.size > 0) {
      try {
        const snap = this.processTree.toSanitizedState({
          steps: [],
          includeThumbnails: false,
        });
        for (const node of snap.nodes) {
          if (node.slotId && activeSlotIds.has(node.slotId)) {
            protectedNodeIds.add(node.nodeId);
            protectedBranchIds.add(node.branchId);
          }
        }
        for (const branch of snap.branches) {
          if (branch.slotId && activeSlotIds.has(branch.slotId)) {
            protectedBranchIds.add(branch.branchId);
            if (branch.headNodeId) protectedNodeIds.add(branch.headNodeId);
            if (branch.forkedFromNodeId) protectedNodeIds.add(branch.forkedFromNodeId);
          }
        }
      } catch {}
    }

    return { protectedNodeIds, protectedBranchIds };
  }

  private stripExtraHostPathsForUi<T>(value: T): T {
    const SENSITIVE_KEYS = new Set([
      'sourceFilePath',
      'privateCopyPath',
      'demoTrialCopyPath',
      'stagingCopyPath',
      'candidateFilePath',
      'sharedFilePath',
      'conflictSharedSnapshotPath',
      'hostPath',
      'hostSlotDir',
      'privateStagingDir',
      'draftRootPath',
    ]);
    if (Array.isArray(value)) {
      return value.map((v) => this.stripExtraHostPathsForUi(v)) as unknown as T;
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (SENSITIVE_KEYS.has(k)) continue;
        out[k] = this.stripExtraHostPathsForUi(v);
      }
      return out as T;
    }
    return value;
  }

  private resolveWorkspaceFileFromRequest(
    req: Record<string, unknown> | null,
    requireWritable: boolean,
  ): { grant: SharedFolderGrant; relativePath: string; hostFilePath: string; fileName: string } {
    let grantId = typeof req?.grantId === 'string' ? req.grantId.trim() : '';
    let relativePath = typeof req?.relativePath === 'string' ? req.relativePath.trim() : '';

    if (!grantId || !relativePath) {
      const files = this.getWorkspaceFilesSnapshot(true);
      const preferred =
        files.find((f) => (!requireWritable || !f.readOnly) && (!grantId || f.grantId === grantId)) ??
        files[0];
      if (!preferred) {
        throw new Error('请先授权共享目录并选择需要操作的工作区文件');
      }
      grantId = grantId || preferred.grantId;
      relativePath = relativePath || preferred.relativePath;
    }

    const grant = this.folderStore.get(grantId);
    if (!grant || !grant.enabled) {
      throw new Error('所选共享目录未启用或授权已撤销');
    }
    if (requireWritable && grant.mode !== 'rw') {
      throw new Error(`共享目录「${grant.mountName}」当前为只读（RO），无法执行写操作`);
    }
    if (
      !relativePath ||
      path.isAbsolute(relativePath) ||
      relativePath.includes('\0') ||
      relativePath.split(/[\\/]/).includes('..')
    ) {
      throw new Error('非法的相对文件路径');
    }
    const rootReal = fs.realpathSync(grant.hostPath);
    const candidatePath = path.resolve(rootReal, relativePath);
    const relCheck = path.relative(rootReal, candidatePath);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error('拒绝访问共享目录范围之外的路径');
    }
    const st = fs.lstatSync(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('拒绝打开符号链接或非普通文件');
    }
    return {
      grant,
      relativePath: relCheck.replace(/\\/g, '/'),
      hostFilePath: candidatePath,
      fileName: path.basename(candidatePath),
    };
  }

  private resolveSourceGrantForExploration(opts: {
    sourceGrantId?: string;
    sourceMountName?: string;
    baseNode?: ProcessTreeNode | null;
  }): SharedFolderGrant {
    const allEnabled = this.folderStore.list().filter((g) => g.enabled);
    if (opts.sourceGrantId) {
      const found = allEnabled.find((g) => g.id === opts.sourceGrantId);
      if (!found) {
        throw Object.assign(new Error(`共享目录授权 "${opts.sourceGrantId}" 不存在或已停用`), {
          code: 'GRANT_NOT_FOUND',
        });
      }
      return found;
    }
    if (opts.sourceMountName) {
      const found = allEnabled.find(
        (g) => g.mountName.toLowerCase() === opts.sourceMountName!.toLowerCase(),
      );
      if (!found) {
        throw Object.assign(new Error(`共享目录 "${opts.sourceMountName}" 不存在或已停用`), {
          code: 'GRANT_NOT_FOUND',
        });
      }
      return found;
    }
    if (opts.baseNode?.sharedFolderSnapshots?.length) {
      for (const snap of opts.baseNode.sharedFolderSnapshots) {
        const grant = allEnabled.find((g) => g.id === snap.grantId && g.mode === 'rw');
        if (grant) return grant;
      }
    }
    const firstRw = allEnabled.find((g) => g.mode === 'rw');
    if (firstRw) return firstRw;
    const firstAny = allEnabled[0];
    if (firstAny) return firstAny;
    throw Object.assign(new Error('请先在设置中授权至少一个读写共享目录再开启探索槽'), {
      code: 'GRANT_NOT_FOUND',
    });
  }

  private async createExplorationSlotFlow(input: {
    baseNodeId?: string;
    premise: string;
    label?: string;
    sourceGrantId?: string;
    sourceMountName?: string;
    taskId?: string;
    ttlMs?: number;
    assignedHarness?: AgentSessionIdentity;
    initiatedBy: 'agent' | 'host_user';
  }) {
    const positions = this.processTree.getPositions();
    let baseNodeId: string | undefined;
    let baseNode: ProcessTreeNode | null = null;
    if (input.baseNodeId) {
      // Stage 7.3 Q1: fail-closed when caller specifies a baseNodeId that does not exist (never silently substitute!)
      const explicitNode = this.processTree.getNode(input.baseNodeId);
      if (!explicitNode) {
        throw Object.assign(
          new Error(`指定的基线节点 "${input.baseNodeId}" 在过程树中不存在，拒绝静默新建替代基线`),
          { code: 'NODE_NOT_FOUND' },
        );
      }
      baseNodeId = explicitNode.nodeId;
      baseNode = explicitNode;
    } else {
      baseNodeId = positions.liveHeadNodeId ?? undefined;
      baseNode = baseNodeId ? this.processTree.getNode(baseNodeId) : null;
      if (!baseNode) {
        // Only auto-create an initial baseline when caller omitted baseNodeId AND no live head exists yet
        const cp = await this.captureTimelineCheckpoint('baseline', '探索基线');
        baseNode =
          this.processTree
            .toSanitizedState({
              steps: [],
              workspaceGeneration: 1,
              controlOwner: this.agentController.getFloorSnapshot().state,
            })
            .nodes.find((n) => n.checkpointId === cp.checkpointId) ?? null;
        baseNodeId = baseNode?.nodeId ?? this.processTree.getPositions().liveHeadNodeId ?? undefined;
      }
    }
    if (!baseNodeId || !baseNode) {
      throw Object.assign(new Error('当前过程树尚无可用基线节点，无法开启并行探索槽'), {
        code: 'NODE_NOT_FOUND',
      });
    }

    const grant = this.resolveSourceGrantForExploration({
      ...(input.sourceGrantId ? { sourceGrantId: input.sourceGrantId } : {}),
      ...(input.sourceMountName ? { sourceMountName: input.sourceMountName } : {}),
      baseNode,
    });

    // Stage 8A Layer S0: Gate Guest Agent exploration requests through TreeStewardKernel
    // (auto-approves within `auto_isolated` or authorized task scope without requiring legacy manual toggle!)
    let effectiveInitiatedBy: 'agent' | 'host_user' = input.initiatedBy;
    if (input.initiatedBy === 'agent') {
      const approval = this.stewardHost.evaluateAgentExploreRequest({
        ...(input.taskId ? { taskId: input.taskId } : {}),
        grantId: grant.id,
        baseNodeId,
        premise: input.premise,
        ...(input.assignedHarness
          ? { harness: input.assignedHarness.harness || input.assignedHarness.label }
          : {}),
      });
      if (approval.verdict !== 'approve') {
        throw Object.assign(new Error(approval.reason), { code: approval.code });
      }
      // S0 approved: pass 'host_user' ONLY to bypass legacy `explorationSlots.policy.enabled === false`
      // (concurrency/task budgets, 4-point grant validation, and rw-only grant check still apply strictly!)
      effectiveInitiatedBy = 'host_user';
    }

    const baseSnapRef = baseNode.sharedFolderSnapshots.find((s) => s.grantId === grant.id);
    const branchLabel =
      input.label ??
      (input.assignedHarness?.label || input.assignedHarness?.harness
        ? `探索 · ${input.assignedHarness.label || input.assignedHarness.harness}`
        : `探索 · ${input.premise.slice(0, 18)}`);

    const slot = await this.explorationSlots.createExplorationSlot({
      sourceGrantId: grant.id,
      baseNodeId,
      ...(baseSnapRef ? { baseSnapshotId: baseSnapRef.snapshotId } : {}),
      branchLabel,
      premise: input.premise,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.assignedHarness ? { assignedHarness: input.assignedHarness } : {}),
      initiatedBy: effectiveInitiatedBy,
      ...(input.initiatedBy === 'host_user' && grant.mode === 'ro'
        ? { allowFromReadOnlyGrant: true }
        : {}),
    });

    let branchResult;
    try {
      branchResult = this.processTree.recordExploreSlotBranch({
        baseNodeId,
        branchId: slot.branchId,
        label: branchLabel,
        premise: input.premise,
        slotId: slot.slotId,
        ...(input.assignedHarness ? { assignedHarness: input.assignedHarness } : {}),
        exploreMode: 'directory_slot',
        sharedFolderSnapshots:
          baseNode.sharedFolderSnapshots.length > 0
            ? baseNode.sharedFolderSnapshots
            : [
                {
                  grantId: grant.id,
                  mountName: grant.mountName,
                  guestPath: `${VM_GUEST_SHARED_ROOT}/${grant.mountName}`,
                  snapshotId: slot.slotId,
                  fileCount: 0,
                  method: 'apfs_clonefile',
                },
              ],
        note: input.premise,
      });
    } catch (err) {
      try {
        this.explorationSlots.releaseSlot(slot.slotId, 'tree_record_failed');
      } catch {}
      throw err;
    }

    try {
      await this.syncFoldersToRunningVm({ skipGrantResync: true });
      const guestVisible = await this.waitForGuestMountVisible(slot.mountName);
      if (!guestVisible) {
        throw Object.assign(
          new Error(
            `Exploration slot "${slot.mountName}" mounted on host but was not visible inside Guest VirtioFS at "${slot.guestPath}"`,
          ),
          { code: 'SLOT_MOUNT_NOT_VISIBLE' },
        );
      }
    } catch (mountErr) {
      // Atomic rollback: never leave an active slot or phantom ProcessTree branch if VM mount fails!
      try {
        this.explorationSlots.releaseSlot(slot.slotId, 'vm_mount_failed');
      } catch {}
      try {
        this.processTree.pruneBranch(branchResult.branch.branchId);
      } catch {}
      await this.syncFoldersToRunningVm({ skipGrantResync: true }).catch(() => {});
      this.emitStateUpdate();
      throw mountErr;
    }
    this.setVmHandoffNotice(
      `🧪 已开出并行探索槽「${slot.mountName}」（${branchLabel} · 原件未改）`,
      6_000,
    );
    this.emitStateUpdate();
    return {
      slot,
      branch: branchResult.branch,
      rootNode: branchResult.rootNode,
    };
  }

  private async releaseExplorationSlotFlow(input: {
    slotId: string;
    slotLeaseId?: string;
    reason?: string;
    sealCheckpoint?: boolean;
    sealLabel?: string;
    agent?: AgentSessionIdentity;
  }): Promise<{
    slot: ExplorationSlotPublicView;
    sealedNodeId?: string;
    prunedBranchId?: string;
    sealError?: string;
    sealFailed?: boolean;
  }> {
    const existing = this.explorationSlots.getSlot(input.slotId);
    if (!existing) {
      throw Object.assign(new Error(`Exploration slot "${input.slotId}" not found`), {
        code: 'SLOT_NOT_FOUND',
      });
    }
    if (input.slotLeaseId) {
      const leaseCheck = this.explorationSlots.validateSlotLease(input.slotId, input.slotLeaseId);
      if (!leaseCheck.valid) {
        throw Object.assign(
          new Error(leaseCheck.reason ?? `Slot lease mismatch for "${input.slotId}"`),
          { code: 'INVALID_SLOT_LEASE' },
        );
      }
    }

    // Stage 7.3 P0-5: Check real directory changes BEFORE releasing when caller skips sealing
    let hasRealUncommittedChanges = true;
    if (input.sealCheckpoint === false) {
      try {
        hasRealUncommittedChanges = await this.explorationSlots.hasUncommittedChanges(input.slotId);
      } catch {
        hasRealUncommittedChanges = true; // Fail-closed: never prune when directory state is unknown
      }
    }

    let sealedNodeId: string | undefined;
    let sealError: string | undefined;
    if (
      input.sealCheckpoint !== false &&
      (existing.status === 'active' || existing.status === 'expired')
    ) {
      try {
        const sealed = await this.explorationSlots.sealSlotCheckpoint(
          input.slotId,
          input.sealLabel ?? `探索封存 · ${existing.branchLabel}`,
        );
        const treeStateForSeal = this.processTree.toSanitizedState({
          steps: [],
          workspaceGeneration: 1,
          controlOwner: this.agentController.getFloorSnapshot().state,
        });
        const matchingBranch = treeStateForSeal.branches.find(
          (b) => b.slotId === input.slotId || b.branchId === existing.branchId,
        );
        const headNode = matchingBranch?.headNodeId
          ? treeStateForSeal.nodes.find((n) => n.nodeId === matchingBranch.headNodeId)
          : undefined;
        const totalChanged =
          sealed.diff.added.length + sealed.diff.modified.length + sealed.diff.deleted.length;
        const sourceGrant = this.folderStore.get(sealed.sourceGrantId);
        const sealedDataDir = this.explorationSlots.getSealedCheckpointDir(
          input.slotId,
          sealed.checkpointId,
        );
        let recordedSnapshotId = sealed.snapshotId;
        let recordedFileCount = sealed.fileCount;
        let recordedMethod = sealed.method;
        if (sourceGrant && sealedDataDir) {
          try {
            // Stage 7.3 P1-2: ALWAYS pass protectedSnapshotIds & record bidirectional checkpoint<->snapshot alias!
            const tmSnap = await this.timeMachine.createSnapshot(
              { ...sourceGrant, hostPath: sealedDataDir },
              sealed.label,
              { protectedSnapshotIds: this.getProtectedSnapshotIdsForGrant(sourceGrant.id) },
            );
            recordedSnapshotId = tmSnap.snapshotId;
            recordedFileCount = tmSnap.fileCount;
            recordedMethod = tmSnap.method;
            try {
              this.explorationSlots.registerTimeMachineSnapshotAlias(
                input.slotId,
                sealed.checkpointId,
                tmSnap.snapshotId,
              );
            } catch {}
          } catch {
            // Fall back to ExplorationSlotManager checkpoint dir via resolveExtraSnapshotDir
          }
        }
        const recorded = this.processTree.recordHostActionNode({
          ...(matchingBranch ? { branchId: matchingBranch.branchId } : {}),
          nodeRole: 'explore_slot',
          trigger: 'explore_slot',
          label: sealed.label,
          slotId: input.slotId,
          changedFileCount: totalChanged,
          seq: Math.max(1, (headNode?.seq ?? 0) + 1),
          mergeSummary: `槽位 ${existing.mountName} 封存（+${sealed.diff.added.length} / ~${sealed.diff.modified.length} / -${sealed.diff.deleted.length}）`,
          ...(input.agent ? { agent: input.agent } : {}),
          sharedFolderSnapshots: [
            {
              grantId: sealed.sourceGrantId,
              mountName: sourceGrant?.mountName ?? sealed.mountName,
              guestPath: sourceGrant
                ? `${VM_GUEST_SHARED_ROOT}/${sourceGrant.mountName}`
                : sealed.guestPath,
              snapshotId: recordedSnapshotId,
              fileCount: recordedFileCount,
              method: recordedMethod,
            },
          ],
        });
        sealedNodeId = recorded.nodeId;
      } catch (err) {
        // Stage 7.3 P0-5: NEVER silently swallow seal failures or claim "已封存并释放" — keep recovery copy & report honestly!
        sealError = err instanceof Error ? err.message : String(err);
        console.error(
          `[batonpass:vm] exploration slot "${input.slotId}" seal failed (preserving host recovery copy):`,
          sealError,
        );
      }
    }
    const released = this.explorationSlots.releaseSlot(
      input.slotId,
      sealError ? `seal_failed_unmounted:${input.reason ?? 'released'}` : (input.reason ?? 'released'),
    );

    // Auto-prune pure empty aborted exploration branches ONLY when:
    // 1. Caller explicitly requested `sealCheckpoint: false`,
    // 2. No seal failure occurred and no sealed progress exists,
    // 3. Real working directory comparison (`hasUncommittedChanges`) confirmed ZERO edits!
    let prunedBranchId: string | undefined;
    if (
      input.sealCheckpoint === false &&
      !sealedNodeId &&
      !sealError &&
      !existing.lastSealedNodeId &&
      !hasRealUncommittedChanges
    ) {
      const treeStateAfter = this.processTree.toSanitizedState({
        steps: [],
        workspaceGeneration: 1,
        controlOwner: this.agentController.getFloorSnapshot().state,
      });
      const matchingBranch = treeStateAfter.branches.find(
        (b) =>
          (b.slotId === input.slotId || b.branchId === existing.branchId) &&
          b.branchId !== treeStateAfter.positions.liveBranchId,
      );
      if (matchingBranch) {
        const branchNodes = treeStateAfter.nodes.filter(
          (n) => n.branchId === matchingBranch.branchId,
        );
        const isPureEmptyExploreBranch =
          branchNodes.length <= 1 &&
          branchNodes.every(
            (n) =>
              n.nodeRole === 'explore_slot' &&
              n.slotId === input.slotId &&
              (n.changedFileCount ?? 0) === 0,
          );
        if (isPureEmptyExploreBranch) {
          try {
            this.processTree.pruneBranch(matchingBranch.branchId);
            prunedBranchId = matchingBranch.branchId;
          } catch {
            // Keep release resilient if branch is protected or already pruned
          }
        }
      }
    }

    await this.syncFoldersToRunningVm({ skipGrantResync: true });
    await this.warmRemainingGuestSlots();
    this.setVmHandoffNotice(
      sealError
        ? `⚠️ 探索槽「${released.slot.mountName}」已卸载，但封存失败（${sealError}）——宿主机副本与分支已保留待恢复`
        : prunedBranchId
          ? `🧹 已取消并清理空探索槽「${released.slot.mountName}」`
          : sealedNodeId
            ? `📦 已封存并释放探索槽「${released.slot.mountName}」`
            : `📦 已释放探索槽「${released.slot.mountName}」（未新建封存节点，分支与本地副本已保留）`,
      sealError ? 10_000 : 5_000,
    );
    this.emitStateUpdate();
    return {
      slot: released.slot,
      ...(sealedNodeId ? { sealedNodeId } : {}),
      ...(prunedBranchId ? { prunedBranchId } : {}),
      ...(sealError ? { sealError, sealFailed: true } : {}),
    };
  }

  private async compareExplorationNodesForGuest(input: {
    nodeIds?: string[];
    fromNodeId?: string;
    toNodeId?: string;
    baseNodeId?: string;
    slotId?: string;
    includeStructuredDiffs?: boolean;
  }): Promise<Record<string, unknown>> {
    if (input.slotId) {
      const changes = await this.explorationSlots.inspectSlotChanges(input.slotId);
      return {
        mode: 'slot_changes',
        changes,
      };
    }
    const nodeIds =
      input.nodeIds && input.nodeIds.length >= 2
        ? input.nodeIds
        : input.fromNodeId && input.toNodeId
          ? [input.fromNodeId, input.toNodeId]
          : [];
    if (nodeIds.length >= 2) {
      const lca = this.processTree.findLowestCommonAncestor(nodeIds);
      const diff = await this.processTree.compareNodesAsync({
        fromNodeId: nodeIds[0]!,
        toNodeId: nodeIds[1]!,
        timeMachine: this.timeMachine,
        resolveExtraSnapshotDir: (_grantId, snapshotId, slotId) =>
          this.explorationSlots.findSealedCheckpointDir(snapshotId, slotId),
      });
      return {
        mode: 'node_compare',
        nodeIds,
        lcaNodeId: lca?.nodeId ?? null,
        diff,
      };
    }
    const fromId = input.fromNodeId ?? input.nodeIds?.[0] ?? this.processTree.getPositions().liveHeadNodeId;
    if (!fromId) {
      throw Object.assign(new Error('至少提供一个 nodeId 或 slotId 才能执行对比'), {
        code: 'INVALID_TARGET',
      });
    }
    const diff = await this.processTree.compareNodeWithLiveAsync({
      nodeId: fromId,
      timeMachine: this.timeMachine,
      resolveGrant: (id) => this.folderStore.get(id),
      resolveExtraSnapshotDir: (_grantId, snapshotId, slotId) =>
        this.explorationSlots.findSealedCheckpointDir(snapshotId, slotId),
    });
    return {
      mode: 'live_compare',
      diff,
    };
  }

  private revokeActiveMergesForGrant(grantId: string): void {
    try {
      for (const plan of this.multiNodeMerge.listPlans()) {
        if (
          plan.targetGrantId === grantId &&
          plan.status !== 'committed' &&
          plan.status !== 'cancelled'
        ) {
          try {
            this.multiNodeMerge.cancelMerge(plan.mergeId, 'source_grant_revoked_or_ro');
          } catch {}
        }
      }
      this.refreshActiveMultiMergeState();
    } catch {}
  }

  private refreshActiveMultiMergeState(preferredMergeId?: string | null): void {
    if (preferredMergeId === null) {
      this.activeMultiMergePlan = null;
      this.activeMergeStagingSlot = null;
      return;
    }
    if (preferredMergeId) {
      const found = this.multiNodeMerge.getPlan(preferredMergeId);
      if (found) {
        const clean = sanitizeMultiNodeMergePlanForPublic(found);
        this.activeMultiMergePlan = clean;
        this.activeMergeStagingSlot = clean.agentMergeSlot ?? null;
        return;
      }
    }
    const plans = this.multiNodeMerge
      .listPlans()
      .filter((p) => p.status !== 'committed' && p.status !== 'cancelled')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const latest = plans[0];
    if (latest) {
      const clean = sanitizeMultiNodeMergePlanForPublic(latest);
      this.activeMultiMergePlan = clean;
      this.activeMergeStagingSlot = clean.agentMergeSlot ?? null;
    } else {
      this.activeMultiMergePlan = null;
      this.activeMergeStagingSlot = null;
    }
  }

  private normalizeConflictResolutionsInput(
    raw: unknown,
  ): MultiNodeConflictResolutionInput[] | undefined {
    if (!raw) return undefined;
    if (Array.isArray(raw)) {
      const out = raw.filter(
        (item): item is MultiNodeConflictResolutionInput =>
          Boolean(item && typeof item === 'object' && typeof (item as { relativePath?: unknown }).relativePath === 'string'),
      );
      return out.length > 0 ? out : undefined;
    }
    if (typeof raw === 'object') {
      const out: MultiNodeConflictResolutionInput[] = [];
      for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
        if (val && typeof val === 'object') {
          const obj = val as Record<string, unknown>;
          const rel = typeof obj.relativePath === 'string' ? obj.relativePath : key;
          out.push({
            relativePath: rel,
            ...(typeof obj.sectionKey === 'string' ? { sectionKey: obj.sectionKey } : {}),
            ...(typeof obj.visitId === 'string' ? { visitId: obj.visitId } : {}),
            ...(typeof obj.companyId === 'string' ? { companyId: obj.companyId } : {}),
            ...(typeof obj.field === 'string' ? { field: obj.field } : {}),
            ...(typeof obj.chosenNodeId === 'string' ? { chosenNodeId: obj.chosenNodeId } : {}),
            ...(typeof obj.customValue === 'string' ? { customValue: obj.customValue } : {}),
            ...(obj.keepBase === true ? { keepBase: true } : {}),
            ...(obj.deleteItem === true ? { deleteItem: true } : {}),
          });
        } else if (typeof val === 'string' && val.trim()) {
          // Support shorthand `{ "relativePath::sectionKey": "nodeIdOrAlias" }` or `{ "relativePath": "nodeId" }`
          const sepIdx = key.indexOf('::');
          if (sepIdx > 0) {
            out.push({
              relativePath: key.slice(0, sepIdx),
              sectionKey: key.slice(sepIdx + 2),
              chosenNodeId: val.trim(),
            });
          } else {
            out.push({
              relativePath: key,
              chosenNodeId: val.trim(),
            });
          }
        }
      }
      return out.length > 0 ? out : undefined;
    }
    return undefined;
  }

  private async handleGuestProposeMerge(input: {
    mergeId?: string;
    taskId?: string;
    selectedNodeIds?: string[];
    instruction?: string;
    summary?: string;
    submit?: boolean;
    agent?: AgentSessionIdentity;
  }): Promise<{
    plan?: Omit<MultiNodeMergePlan, 'privateStagingDir'>;
    slot?: AgentMergeStagingSlotPublicView;
    status: string;
    requiresHumanConfirmation: true;
  }> {
    // Layer 3 Agent submission flow (`bp merge-propose --merge-id <id> --submit`)
    if (input.submit === true && input.mergeId) {
      this.multiNodeMerge.submitAgentMergeOutput(input.mergeId, {
        ...(input.agent ? { agent: input.agent } : {}),
        summary: input.summary ?? 'Agent 已在独立合并槽产出候选结果，等待宿主机核验与人工确认',
      });
      const verification = this.multiNodeMerge.verifyAgentMergeOutput(input.mergeId);
      const cleanPlan = sanitizeMultiNodeMergePlanForPublic(verification.plan);
      this.refreshActiveMultiMergeState(input.mergeId);
      this.setVmHandoffNotice(
        verification.slot.noEffectiveChanges
          ? 'ℹ️ Agent 提交的融合产出相对主线无有效改动，请复查 output/ 后重新提交'
          : '🔀 Agent 已提交合并候选并经宿主机独立核验（不可变候选已冻结），请在过程树确认合入',
        8_000,
      );
      this.emitStateUpdate();
      return {
        plan: cleanPlan,
        slot: verification.slot,
        status: cleanPlan.status,
        requiresHumanConfirmation: true as const,
      };
    }

    const selectedNodeIds = input.selectedNodeIds ?? [];
    if (selectedNodeIds.length < 2) {
      throw Object.assign(
        new Error('bp.tree.propose_merge requires at least 2 selectedNodeIds (or --merge-id + --submit)'),
        { code: 'INVALID_TARGET' },
      );
    }
    const instruction = input.instruction ?? input.summary ?? '合并所选节点改动';
    const rawPlan = await this.multiNodeMerge.planMultiNodeMerge({
      ...(input.mergeId ? { mergeId: input.mergeId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      selectedNodeIds,
      instruction,
    });
    let slot: AgentMergeStagingSlotPublicView | undefined;
    const needsLayer3 =
      rawPlan.requiresAgentSlot ||
      rawPlan.filePlans.some((f) => f.layer === 'agent_semantic_slot' && f.selected);
    if (needsLayer3) {
      slot = this.multiNodeMerge.openAgentMergeSlot(rawPlan.mergeId);
      try {
        await this.syncFoldersToRunningVm({ skipGrantResync: true });
        const visible = await this.waitForGuestMountVisible(slot.mountName);
        if (!visible) {
          throw Object.assign(
            new Error(`Merge slot "${slot.mountName}" was not visible inside Guest VirtioFS`),
            { code: 'SLOT_MOUNT_NOT_VISIBLE' },
          );
        }
      } catch (mountErr) {
        try {
          this.multiNodeMerge.cancelMerge(rawPlan.mergeId, 'vm_mount_failed');
        } catch {}
        await this.syncFoldersToRunningVm({ skipGrantResync: true }).catch(() => {});
        this.emitStateUpdate();
        throw mountErr;
      }
    }
    const latestPlan = this.multiNodeMerge.getPlan(rawPlan.mergeId) ?? rawPlan;
    const cleanPlan = sanitizeMultiNodeMergePlanForPublic(latestPlan);
    this.refreshActiveMultiMergeState(rawPlan.mergeId);
    this.setVmHandoffNotice(
      slot
        ? `🔀 Agent 提交多节点合并提案并挂载隔离槽「${slot.mountName}」（需人工确认才落盘）`
        : '🔀 Agent 已生成多节点合并草案（需人工在过程树确认才落盘）',
      8_000,
    );
    this.emitStateUpdate();
    return {
      plan: cleanPlan,
      ...(slot ? { slot } : {}),
      status: cleanPlan.status,
      requiresHumanConfirmation: true as const,
    };
  }

  private buildFallbackMergeHandoffPrompt(slot: AgentMergeStagingSlotPublicView): string {
    if (slot.handoffPrompt && slot.handoffPrompt.trim()) {
      return slot.handoffPrompt;
    }
    const briefPath = slot.mergeBriefGuestPath ?? `${slot.guestRootPath}/inputs/MERGE_BRIEF.md`;
    return [
      `请在 BatonPass 隔离语义融合槽（mergeId: ${slot.mergeId}）中完成多节点深度融合，不要直接修改主线共享目录：`,
      `1. 先阅读融合任务单：${briefPath}`,
      `2. 对比只读 inputs/ 版本，按融合目标「${slot.instruction || '融合选定节点改动'}」写出跨文件一致的融合版本到：${slot.writableOutputGuestPath}`,
      `3. 自检跨文件一致性后调用 bp_tree_propose_merge({ mergeId: "${slot.mergeId}", submit: true, summary: "<融合摘要>" }) 提交。`,
    ].join('\n');
  }

  private async copyMergeBriefToClipboards(
    slot: AgentMergeStagingSlotPublicView,
  ): Promise<{ hostSynced: boolean; guestSynced: boolean; prompt: string }> {
    const prompt = this.buildFallbackMergeHandoffPrompt(slot);
    let hostSynced = false;
    let guestSynced = false;
    try {
      clipboard.writeText(prompt);
      hostSynced = true;
    } catch {}
    if (
      this.vmProc &&
      (this.state === 'running' || this.state === 'paused') &&
      this.agentController.getGuestState().connected
    ) {
      try {
        await this.sendVmRpc(
          'vm.guest_rpc',
          { method: 'guest.set_clipboard', params: { text: prompt }, timeoutMs: 5_000 },
          8_000,
        );
        guestSynced = true;
      } catch {}
    }
    return { hostSynced, guestSynced, prompt };
  }

  private async handleTimelineMultiMergeAction(
    action: string,
    req: Record<string, unknown> | null,
  ): Promise<Record<string, unknown>> {
    switch (action) {
      case 'tree_plan_multi_merge': {
        const selectedNodeIds = Array.isArray(req?.selectedNodeIds)
          ? req.selectedNodeIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : [];
        if (selectedNodeIds.length < 2) {
          return { ok: false, error: '请至少选择 2 个过程树节点进行合并' };
        }
        const instruction =
          typeof req?.instruction === 'string' ? req.instruction.trim().slice(0, 800) : '';
        const mergeMode = req?.mergeMode === 'agent_semantic' ? 'agent_semantic' : 'auto';
        const taskId =
          typeof req?.taskId === 'string' && req.taskId.trim()
            ? req.taskId.trim().slice(0, 80)
            : undefined;
        const plan = await this.multiNodeMerge.planMultiNodeMerge({
          selectedNodeIds,
          instruction: instruction || '合并选定节点改动',
          mergeMode,
          ...(taskId ? { taskId } : {}),
          ...(typeof req?.targetBranchId === 'string' && req.targetBranchId.trim()
            ? { targetBranchId: req.targetBranchId.trim() }
            : {}),
          ...(typeof req?.targetGrantId === 'string' && req.targetGrantId.trim()
            ? { targetGrantId: req.targetGrantId.trim() }
            : {}),
          ...(typeof req?.baseNodeId === 'string' && req.baseNodeId.trim()
            ? { baseNodeId: req.baseNodeId.trim() }
            : {}),
        });
        let openedSlot: AgentMergeStagingSlotPublicView | undefined;
        let clipboardSync: { hostSynced: boolean; guestSynced: boolean } | undefined;
        if (mergeMode === 'agent_semantic') {
          openedSlot = this.multiNodeMerge.openAgentMergeSlot(plan.mergeId);
          try {
            await this.syncFoldersToRunningVm({ skipGrantResync: true });
            const visible = await this.waitForGuestMountVisible(openedSlot.mountName);
            if (!visible) {
              throw Object.assign(
                new Error(
                  `Layer 3 语义融合槽 "${openedSlot.mountName}" 挂载后未在虚拟机内出现`,
                ),
                { code: 'SLOT_MOUNT_NOT_VISIBLE' },
              );
            }
          } catch (mountErr) {
            try {
              this.multiNodeMerge.cancelMerge(plan.mergeId, 'vm_mount_failed');
            } catch {}
            await this.syncFoldersToRunningVm({ skipGrantResync: true }).catch(() => {});
            this.refreshActiveMultiMergeState(plan.mergeId);
            this.emitStateUpdate();
            throw mountErr;
          }
          // Stage 7.3 Q2: Do NOT silently overwrite host/guest clipboard unless explicitly requested; expose via bp.context inbox by default
          if (req?.copyToClipboard === true) {
            const synced = await this.copyMergeBriefToClipboards(openedSlot);
            clipboardSync = { hostSynced: synced.hostSynced, guestSynced: synced.guestSynced };
          }
          this.setVmHandoffNotice(
            clipboardSync?.guestSynced
              ? `🤖 已挂载深度融合槽「${openedSlot.mountName}」并复制融合任务单到剪贴板（待领取，回 DSH 按 ⌘V 发送）`
              : `🤖 已挂载深度融合槽「${openedSlot.mountName}」（任务单已入 bp.context 收件箱待领取；inputs/ 只读，结果写 output/）`,
            8_000,
          );
        }
        const latestPlan = this.multiNodeMerge.getPlan(plan.mergeId) ?? plan;
        const cleanPlan = sanitizeMultiNodeMergePlanForPublic(latestPlan);
        // Stage 8A (Codex §4): Auto-compute zero-API-key deterministic Decision Impact Map for instant visibility
        let initialImpactMap: Record<string, unknown> | undefined;
        try {
          const analyzed = this.stewardHost.analyzeMergeImpact(plan.mergeId);
          initialImpactMap = stripHostSecretsForGuest(analyzed.impactMap) as unknown as Record<string, unknown>;
        } catch {
          // Best-effort offline scan; never block merge planning
        }
        this.refreshActiveMultiMergeState(plan.mergeId);
        this.emitStateUpdate();
        return {
          ok: true,
          plan: cleanPlan,
          ...(openedSlot ? { slot: openedSlot } : {}),
          ...(clipboardSync ? { clipboardSync } : {}),
          ...(initialImpactMap ? { impactMap: initialImpactMap } : {}),
          steward: this.stewardHost.getPublicSnapshot(plan.mergeId),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_toggle_merge_file': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        const relativePath = typeof req?.relativePath === 'string' ? req.relativePath.trim() : '';
        if (!mergeId || !relativePath) {
          return { ok: false, error: 'Missing mergeId or relativePath' };
        }
        const updated = this.multiNodeMerge.toggleFileSelection(
          mergeId,
          relativePath,
          typeof req?.selected === 'boolean' ? req.selected : undefined,
        );
        const cleanPlan = sanitizeMultiNodeMergePlanForPublic(updated);
        this.refreshActiveMultiMergeState(mergeId);
        this.emitStateUpdate();
        return { ok: true, plan: cleanPlan, payload: this.buildTimelineWindowPayload() };
      }

      case 'tree_resolve_merge_conflict': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) return { ok: false, error: 'Missing mergeId' };
        const rawResolution =
          req?.resolution && typeof req.resolution === 'object'
            ? (req.resolution as Record<string, unknown>)
            : req ?? {};
        const relativePath =
          typeof rawResolution.relativePath === 'string' ? rawResolution.relativePath.trim() : '';
        if (!relativePath) return { ok: false, error: 'Missing relativePath for conflict resolution' };
        const updated = this.multiNodeMerge.resolveConflictChoice(mergeId, {
          relativePath,
          ...(typeof rawResolution.sectionKey === 'string'
            ? { sectionKey: rawResolution.sectionKey }
            : {}),
          ...(typeof rawResolution.visitId === 'string' ? { visitId: rawResolution.visitId } : {}),
          ...(typeof rawResolution.companyId === 'string'
            ? { companyId: rawResolution.companyId }
            : {}),
          ...(typeof rawResolution.field === 'string' ? { field: rawResolution.field } : {}),
          ...(typeof rawResolution.chosenNodeId === 'string'
            ? { chosenNodeId: rawResolution.chosenNodeId }
            : {}),
          ...(typeof rawResolution.customValue === 'string'
            ? { customValue: rawResolution.customValue }
            : {}),
          ...(rawResolution.keepBase === true ? { keepBase: true } : {}),
          ...(rawResolution.deleteItem === true ? { deleteItem: true } : {}),
        });
        const cleanPlan = sanitizeMultiNodeMergePlanForPublic(updated);
        this.refreshActiveMultiMergeState(mergeId);
        this.emitStateUpdate();
        return { ok: true, plan: cleanPlan, payload: this.buildTimelineWindowPayload() };
      }

      case 'tree_open_agent_merge_slot': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) return { ok: false, error: 'Missing mergeId' };
        const slot = this.multiNodeMerge.openAgentMergeSlot(mergeId);
        try {
          await this.syncFoldersToRunningVm({ skipGrantResync: true });
          const visible = await this.waitForGuestMountVisible(slot.mountName);
          if (!visible) {
            throw Object.assign(
              new Error(`Layer 3 语义融合槽 "${slot.mountName}" 挂载后未在虚拟机内出现`),
              { code: 'SLOT_MOUNT_NOT_VISIBLE' },
            );
          }
        } catch (mountErr) {
          try {
            this.multiNodeMerge.cancelMerge(mergeId, 'vm_mount_failed');
          } catch {}
          await this.syncFoldersToRunningVm({ skipGrantResync: true }).catch(() => {});
          this.refreshActiveMultiMergeState(mergeId);
          this.emitStateUpdate();
          throw mountErr;
        }
        let clipboardSync: { hostSynced: boolean; guestSynced: boolean } | undefined;
        if (req?.copyToClipboard === true) {
          const synced = await this.copyMergeBriefToClipboards(slot);
          clipboardSync = { hostSynced: synced.hostSynced, guestSynced: synced.guestSynced };
        }
        this.refreshActiveMultiMergeState(mergeId);
        this.setVmHandoffNotice(
          clipboardSync?.guestSynced
            ? `🤖 已挂载深度融合槽「${slot.mountName}」并复制融合任务单到剪贴板（待领取，回 DSH 按 ⌘V 发送）`
            : `🧪 已挂载 Layer 3 语义合并隔离槽「${slot.mountName}」（任务单已入 bp.context 收件箱待领取；inputs/ 只读，结果写 output/）`,
          7_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          slot,
          ...(clipboardSync ? { clipboardSync } : {}),
          plan: this.activeMultiMergePlan,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_promote_merge_to_agent': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) return { ok: false, error: 'Missing mergeId' };
        const instruction =
          typeof req?.instruction === 'string' && req.instruction.trim()
            ? req.instruction.trim().slice(0, 800)
            : undefined;
        const promoted = this.multiNodeMerge.promoteToAgentSemanticSlot(mergeId, {
          ...(instruction ? { instruction } : {}),
        });
        try {
          await this.syncFoldersToRunningVm({ skipGrantResync: true });
          const visible = await this.waitForGuestMountVisible(promoted.slot.mountName);
          if (!visible) {
            throw Object.assign(
              new Error(`Layer 3 语义融合槽 "${promoted.slot.mountName}" 挂载后未在虚拟机内出现`),
              { code: 'SLOT_MOUNT_NOT_VISIBLE' },
            );
          }
        } catch (mountErr) {
          try {
            this.multiNodeMerge.cancelMerge(mergeId, 'vm_mount_failed');
          } catch {}
          await this.syncFoldersToRunningVm({ skipGrantResync: true }).catch(() => {});
          this.refreshActiveMultiMergeState(mergeId);
          this.emitStateUpdate();
          throw mountErr;
        }
        // Stage 7.3 Q2: Only sync clipboard when explicitly requested via `copyToClipboard: true`
        let clipboardSync: { hostSynced: boolean; guestSynced: boolean } | undefined;
        if (req?.copyToClipboard === true) {
          const synced = await this.copyMergeBriefToClipboards(promoted.slot);
          clipboardSync = { hostSynced: synced.hostSynced, guestSynced: synced.guestSynced };
        }
        this.refreshActiveMultiMergeState(mergeId);
        this.setVmHandoffNotice(
          clipboardSync?.guestSynced
            ? `🤖 已升级为 Agent 深度语义融合并复制任务单到剪贴板（待领取，回 DSH 按 ⌘V 发送）`
            : `🤖 已升级为 Agent 深度语义融合（槽位「${promoted.slot.mountName}」已就绪，任务单已入 bp.context 收件箱待领取）`,
          8_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          slot: promoted.slot,
          ...(clipboardSync ? { clipboardSync } : {}),
          plan: this.activeMultiMergePlan,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_send_merge_brief_to_guest': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) return { ok: false, error: 'Missing mergeId' };
        const found = this.multiNodeMerge.getPlan(mergeId);
        const slot = found?.agentMergeSlot;
        if (!slot) {
          return { ok: false, error: '当前合并方案尚未开启 Layer 3 语义融合槽' };
        }
        const synced = await this.copyMergeBriefToClipboards(slot);
        this.setVmHandoffNotice(
          synced.guestSynced
            ? '📋 已复制融合任务单（待领取）到宿主机与虚拟机剪贴板，回到 DSH 按 ⌘V 发送'
            : '📋 已复制融合任务单（待领取）到宿主机剪贴板（虚拟机未连接时可手动粘贴）',
          6_000,
        );
        this.emitStateUpdate();
        return {
          ok: true,
          ...synced,
        };
      }

      case 'tree_verify_agent_merge_slot': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) return { ok: false, error: 'Missing mergeId' };
        const verification = this.multiNodeMerge.verifyAgentMergeOutput(mergeId);
        const cleanPlan = sanitizeMultiNodeMergePlanForPublic(verification.plan);
        this.refreshActiveMultiMergeState(mergeId);
        this.emitStateUpdate();
        return {
          ok: true,
          verification: stripHostSecretsForGuest(verification),
          plan: cleanPlan,
          payload: this.buildTimelineWindowPayload(),
        };
      }

      case 'tree_commit_multi_merge': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) return { ok: false, error: 'Missing mergeId' };
        const selectedFiles = Array.isArray(req?.selectedRelativePaths)
          ? req.selectedRelativePaths.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : Array.isArray(req?.selectedFiles)
            ? req.selectedFiles.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            : undefined;
        const conflictResolutions = this.normalizeConflictResolutionsInput(req?.conflictResolutions);
        const approvalToken =
          typeof req?.approvalToken === 'string' && req.approvalToken.trim()
            ? req.approvalToken.trim()
            : undefined;
        const ignoreDependencyDrift = req?.ignoreDependencyDrift === true;

        // Stage 7.3 P0-1 / §2B: Ensure startup reconciliation finished AND serialize multi-node
        // merge commit inside WorkspaceCoordinator so it never races with switch_branch / rewind!
        await this.collabLandingService.waitForStartupReconcile();
        return await this.workspaceCoordinator.runExclusive(async () => {
          const prePlan = this.multiNodeMerge.getPlan(mergeId);
          if (prePlan?.targetBranchId) {
            const positions = this.processTree.getPositions();
            const targetBranch = this.processTree.getBranch(prePlan.targetBranchId);
            if (targetBranch && positions.liveBranchId !== prePlan.targetBranchId) {
              const cleanPre = sanitizeMultiNodeMergePlanForPublic(prePlan);
              this.refreshActiveMultiMergeState(mergeId);
              this.emitStateUpdate();
              return {
                ok: false,
                code: 'STALE_TARGET_BRANCH',
                error: '当前活跃分支在预览后已切换，禁止向旧预览目标写入；请切换回目标分支或重新预览后再合入',
                plan: cleanPre,
                payload: this.buildTimelineWindowPayload(),
              };
            }
            if (
              targetBranch &&
              prePlan.targetHeadNodeId &&
              targetBranch.headNodeId &&
              targetBranch.headNodeId !== prePlan.targetHeadNodeId
            ) {
              const cleanPre = sanitizeMultiNodeMergePlanForPublic(prePlan);
              this.refreshActiveMultiMergeState(mergeId);
              this.emitStateUpdate();
              return {
                ok: false,
                code: 'STALE_TARGET_HEAD',
                error: '目标分支头节点在预览后已推进变化，请重新预览并核验后再合入主线',
                plan: cleanPre,
                payload: this.buildTimelineWindowPayload(),
              };
            }
          }

          const result = await this.multiNodeMerge.commitMultiNodeMerge(mergeId, {
            humanConfirmed: true,
            approvalGrantGeneration: this.folderGrantGeneration,
            expectedWorkspaceRevision: this.agentController.getTimelineState().workspaceRevision ?? 0,
            ...(approvalToken ? { approvalToken } : {}),
            ...(ignoreDependencyDrift ? { ignoreDependencyDrift: true } : {}),
            ...(selectedFiles && selectedFiles.length > 0 ? { selectedFiles } : {}),
            ...(conflictResolutions ? { conflictResolutions } : {}),
            ...(typeof req?.label === 'string' && req.label.trim()
              ? { label: req.label.trim().slice(0, 100) }
              : {}),
            ...(typeof req?.reason === 'string' && req.reason.trim()
              ? { reason: req.reason.trim().slice(0, 240) }
              : {}),
          });
          await this.syncFoldersToRunningVm({ skipGrantResync: true });
          this.invalidateWorkspaceFilesCache();
          const cleanPlan = sanitizeMultiNodeMergePlanForPublic(result.plan);
          const committedWithWrites =
            result.status === 'committed' && result.appliedFiles.length > 0;
          const isNoOp =
            result.status === 'no_op' ||
            (result.status === 'committed' && result.appliedFiles.length === 0);

          if (committedWithWrites) {
            this.stewardHost.clearMergeState(mergeId);
            this.refreshActiveMultiMergeState(null);
            this.setVmHandoffNotice(
              `🔀 多节点合并已核验落盘（写入 ${result.appliedFiles.length} 个文件并生成 DAG 汇合节点，原分支完整保留）`,
              7_000,
            );
          } else if (isNoOp) {
            this.stewardHost.clearMergeState(mergeId);
            this.refreshActiveMultiMergeState(null);
            this.setVmHandoffNotice(
              'ℹ️ 本次合并无实际改动（目标主线已与所选内容一致，未写入新文件）',
              6_000,
            );
          } else {
            this.refreshActiveMultiMergeState(mergeId);
            if (
              result.status === 'rejected_approval_stale' ||
              result.status === 'rejected_dependency_drifted'
            ) {
              this.setVmHandoffNotice(
                '⚠️ 确认版本或上下文依赖已变化，请重新核验预览后再确认合入',
                8_000,
              );
            }
          }
          this.emitStateUpdate();
          const committedOrNoop = result.status === 'committed' || result.status === 'no_op';
          return {
            ok: committedOrNoop,
            ...(committedOrNoop
              ? {}
              : {
                  code: result.status,
                  error: result.reason ?? `合并未提交：${result.status}`,
                }),
            result: stripHostSecretsForGuest({
              ...result,
              plan: cleanPlan,
            }),
            plan: cleanPlan,
            payload: this.buildTimelineWindowPayload(),
          };
        });
      }

      case 'tree_cancel_multi_merge': {
        const mergeId =
          (typeof req?.mergeId === 'string' && req.mergeId.trim()) ||
          this.activeMultiMergePlan?.mergeId ||
          '';
        if (!mergeId) return { ok: false, error: 'Missing mergeId' };
        const cancelled = this.multiNodeMerge.cancelMerge(
          mergeId,
          typeof req?.reason === 'string' ? req.reason.slice(0, 200) : 'cancelled_by_user',
        );
        this.stewardHost.clearMergeState(mergeId);
        await this.syncFoldersToRunningVm({ skipGrantResync: true });
        this.refreshActiveMultiMergeState(null);
        this.emitStateUpdate();
        return {
          ok: true,
          plan: sanitizeMultiNodeMergePlanForPublic(cancelled),
          payload: this.buildTimelineWindowPayload(),
        };
      }

      default:
        return { ok: false, error: `Unknown multi-merge action: "${action}"` };
    }
  }

  private getProtectedSnapshotIdsForGrant(
    grantId: string,
    extraIds: readonly string[] = [],
  ): string[] {
    const set = new Set<string>(extraIds.filter(Boolean));
    const active = this.agentController.listActiveCheckpointSnapshotIdsByGrant().get(grantId);
    if (active) {
      for (const id of active) set.add(id);
    }
    const treeProtected = this.processTree.getProtectedSnapshotIdsByGrant().get(grantId);
    if (treeProtected) {
      for (const id of treeProtected) set.add(id);
    }
    const lastId = this.folderStore.get(grantId)?.lastSnapshotId;
    if (lastId) set.add(lastId);
    return [...set];
  }

  private clearAutoFileCheckpointTimer(): void {
    if (this.autoFileCheckpointTimer) {
      clearTimeout(this.autoFileCheckpointTimer);
      this.autoFileCheckpointTimer = null;
    }
    this.autoFileCheckpointFirstDirtyAt = 0;
  }

  private clearSuppressRescanTimer(): void {
    if (this.suppressRescanTimer) {
      clearTimeout(this.suppressRescanTimer);
      this.suppressRescanTimer = null;
    }
  }

  /**
   * Codex §1.4: guarantees a forced post-suppression content-dirty rescan right after
   * `REWIND_FSEVENT_SUPPRESS_MS` expires so a genuine save during suppression is never missed.
   */
  private schedulePostSuppressionRescan(): void {
    if (this.shuttingDown) return;
    this.clearSuppressRescanTimer();
    const waitMs = Math.max(50, this.suppressAutoFileCheckpointUntil - Date.now() + 50);
    this.suppressRescanTimer = setTimeout(() => {
      this.suppressRescanTimer = null;
      if (this.shuttingDown || this.state !== 'running' || this.vmHumanTakeover || this.rewindBusy) {
        return;
      }
      void this.captureContentDirtyCheckpointIfNeeded('file_change').catch((err) => {
        console.error(
          '[batonpass:vm] post-suppression rescan checkpoint failed:',
          err instanceof Error ? err.message : err,
        );
      });
    }, waitMs);
    this.suppressRescanTimer.unref?.();
  }

  private scheduleAutoFileCheckpoint(delayMs: number): void {
    if (
      this.shuttingDown ||
      this.state !== 'running' ||
      this.vmHumanTakeover ||
      this.rewindBusy
    ) {
      return;
    }
    const now = Date.now();
    if (now < this.suppressAutoFileCheckpointUntil) {
      this.schedulePostSuppressionRescan();
      return;
    }
    if (this.autoFileCheckpointTimer) {
      clearTimeout(this.autoFileCheckpointTimer);
      this.autoFileCheckpointTimer = null;
    }
    if (this.autoFileCheckpointFirstDirtyAt === 0) {
      this.autoFileCheckpointFirstDirtyAt = now;
    }
    const requestedDelay = Math.max(100, Math.min(10_000, Math.floor(delayMs)));
    // Codex §1.4 max-wait cap: continuous writes cannot defer checkpoint capture past AUTO_FILE_CHECKPOINT_MAX_WAIT_MS
    const remainingMaxWait = Math.max(
      0,
      this.autoFileCheckpointFirstDirtyAt + AUTO_FILE_CHECKPOINT_MAX_WAIT_MS - now,
    );
    const effectiveDelay = Math.min(requestedDelay, remainingMaxWait);
    this.autoFileCheckpointTimer = setTimeout(() => {
      this.autoFileCheckpointTimer = null;
      this.autoFileCheckpointFirstDirtyAt = 0;
      void this.captureContentDirtyCheckpointIfNeeded('file_change').catch((err) => {
        console.error(
          '[batonpass:vm] auto file_change checkpoint failed:',
          err instanceof Error ? err.message : err,
        );
      });
    }, effectiveDelay);
    this.autoFileCheckpointTimer.unref?.();
  }

  /**
   * Computes exact non-noisy file mutations across all enabled RW shared folders relative to each
   * folder's last timeline checkpoint baseline (falls back to `grant.lastSnapshotId`), strictly non-blocking
   * via `ApfsFolderTimeMachine.previewDiffAsync` (or reusing a verified-fresh `folderRadar.getCachedDiff`, Stage 5A #299).
   */
  private async inspectDirtySharedFoldersSinceLastCheckpointAsync(): Promise<InspectDirtySharedFoldersResult> {
    return await inspectDirtySharedFoldersAsync({
      grants: this.folderStore.list(),
      lastCheckpointSnapshotByGrant: this.lastCheckpointSnapshotByGrant,
      listSnapshots: (grantId) => this.timeMachine.listSnapshots(grantId),
      getCachedDiff: (grantId) => this.folderRadar.getCachedDiff(grantId),
      canUseCachedDiff: (grant, baselineSnapId) =>
        baselineSnapId === grant.lastSnapshotId &&
        this.lastRadarRefreshAt > 0 &&
        Date.now() - this.lastRadarRefreshAt <= 5_000 &&
        (this.lastRawFsEventAtByGrant.get(grant.id) ?? 0) <= this.lastRadarRefreshAt,
      previewDiffAsync: (hostPath, snapshotPath) =>
        this.timeMachine.previewDiffAsync(hostPath, snapshotPath),
    });
  }

  private async executeCaptureTimelineCheckpoint(
    trigger: VmTimelineCheckpointTrigger,
    label: string,
    opts?: {
      changedFileCount?: number;
      hasUnknownFolders?: boolean;
      note?: string;
      agent?: AgentSessionIdentity;
    },
  ): Promise<{ checkpoint: VmTimelineCheckpoint; treeNode: ProcessTreeNode | null }> {
    if (this.workspaceCoordinator.isRecoveryRequired()) {
      throw new Error('工作区处于待恢复核对锁定状态，请先核对工作区并解除写锁后再创建检查点');
    }
    const safeLabel = sanitizeOverlayText(label || '时间轴检查点', 80) || '时间轴检查点';
    const rwGrants = this.folderStore.list().filter((g) => g.enabled && g.mode === 'rw');
    const folderSnaps: VmCheckpointFolderSnapshotRef[] = [];
    let recordedNewFolderBaseline = false;
    let failedFolderCount = 0;

    for (const grant of rwGrants) {
      try {
        const protectedSnapshotIds = this.getProtectedSnapshotIdsForGrant(grant.id);
        const snap = await this.timeMachine.createSnapshot(grant, safeLabel, {
          protectedSnapshotIds,
        });
        this.lastCheckpointSnapshotByGrant.set(grant.id, snap.snapshotId);
        if (!grant.lastSnapshotId) {
          this.folderStore.recordSnapshot(grant.id, snap.snapshotId, snap.createdAt);
          recordedNewFolderBaseline = true;
        }
        folderSnaps.push({
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: `${VM_GUEST_SHARED_ROOT}/${grant.mountName}`,
          snapshotId: snap.snapshotId,
          fileCount: snap.fileCount,
          method: snap.method,
        });
      } catch (err) {
        failedFolderCount += 1;
        console.error(
          `[batonpass:vm] timeline checkpoint APFS snapshot skipped for ${grant.mountName}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    if (recordedNewFolderBaseline && !this.shuttingDown) {
      this.syncFolderRadar();
    }

    // Stage 5B-UX2 (#321): capture host-local visual Process Tree desktop thumbnail decoupled from passive recordingEnabled
    // (fail-closed on Keychain/1Password/password fields; strictly stripped from MCP getPublicSummary & JSONL export!)
    const thumbCapture = await this.captureHostTreeThumbnailAsync();
    const thumbnailBase64 = thumbCapture.thumbnailBase64;
    const privacyRedacted = Boolean(thumbCapture.privacyRedacted);

    const cp = this.agentController.recordCheckpoint({
      label: safeLabel,
      trigger,
      sharedFolderSnapshots: folderSnaps,
      changedFileCount:
        typeof opts?.changedFileCount === 'number'
          ? opts.changedFileCount
          : this.folderRadar.getTotalChangedCount(),
      ...(thumbnailBase64 ? { thumbnailBase64 } : {}),
      ...(privacyRedacted ? { privacyRedacted: true } : {}),
      recordAsStep: true,
    });
    const isPartial =
      failedFolderCount > 0 ||
      Boolean(opts?.hasUnknownFolders) ||
      (rwGrants.length > 0 && folderSnaps.length < rwGrants.length) ||
      folderSnaps.length === 0;
    let treeNode: ProcessTreeNode | null = null;
    try {
      const noteText =
        failedFolderCount > 0
          ? `有 ${failedFolderCount} 个共享目录快照未成功封存，已诚实标记为部分节点`
          : opts?.hasUnknownFolders
            ? '部分共享目录差异状态未知，已诚实标记为部分节点'
            : opts?.note;
      treeNode = this.processTree.recordSealedCheckpoint(cp, {
        kind: isPartial ? 'partial' : 'sealed',
        ...(noteText ? { note: noteText } : {}),
        ...(opts?.agent ? { agent: opts.agent } : {}),
      });
    } catch (err) {
      console.error(
        '[batonpass:vm] processTree.recordSealedCheckpoint failed:',
        err instanceof Error ? err.message : err,
      );
    }
    if (!this.shuttingDown) {
      this.emitStateUpdate();
    }
    return { checkpoint: cp, treeNode };
  }

  /**
   * Serialized content-dirty checkpoint capture via unified `WorkspaceCoordinator.runExclusive`:
   * uses tri-state detection (`clean | dirty | unknown`, Codex P1-3) so missing snapshots or scan
   * errors NEVER silently masquerade as `'clean'`.
   */
  captureContentDirtyCheckpointIfNeeded(
    trigger: 'file_change' | 'handoff',
  ): Promise<VmTimelineCheckpoint | null> {
    return this.workspaceCoordinator.runExclusive(async () => {
      if (this.shuttingDown || this.rewindBusy || this.workspaceCoordinator.isRecoveryRequired()) {
        return null;
      }
      if (trigger === 'file_change') {
        if (
          this.state !== 'running' ||
          this.vmHumanTakeover ||
          Date.now() < this.suppressAutoFileCheckpointUntil
        ) {
          return null;
        }
      } else if (this.state !== 'running' && this.state !== 'paused') {
        return null;
      }
      const scan = await this.inspectDirtySharedFoldersSinceLastCheckpointAsync();
      if (scan.status === 'clean') {
        return null;
      }
      if (scan.status === 'unknown' && !scan.dirty) {
        const names = scan.unknownGrants.map((u) => u.mountName).join('、') || '共享目录';
        this.setVmHandoffNotice(
          `⚠️ 共享目录（${names}）差异状态未知（快照缺失或扫描异常），未误判为干净，请核对或手动创建检查点`,
        );
        this.emitStateUpdate();
        return null;
      }
      const prefix = trigger === 'handoff' ? '人类交还' : '文件变化';
      const label = formatFileChangeCheckpointLabel(scan.changes, prefix);
      const res = await this.executeCaptureTimelineCheckpoint(trigger, label, {
        changedFileCount: scan.totalChanged,
        hasUnknownFolders: scan.unknownGrants.length > 0,
      });
      return res.checkpoint;
    });
  }

  /**
   * Captures a serialized APFS timeline checkpoint across all enabled RW shared folders via
   * `WorkspaceCoordinator.runExclusive`, protecting all active timeline snapshot IDs from `N=5` pruning.
   */
  captureTimelineCheckpoint(
    trigger: VmTimelineCheckpointTrigger,
    label: string,
  ): Promise<VmTimelineCheckpoint> {
    return this.workspaceCoordinator.runExclusive(async () => {
      const res = await this.executeCaptureTimelineCheckpoint(trigger, label);
      return res.checkpoint;
    });
  }

  /**
   * P0-2/P0-3/P0-4 writer quiescence check before any host folder restore touches disk:
   * waits up to `GUEST_WRITER_QUIESCE_TIMEOUT_MS` for active in-flight Guest RPC ops to complete;
   * if Guest writers remain active past timeout, locks `recoveryRequired` fail-closed and aborts restore!
   */
  private async assertGuestWritersQuiescentForRestore(): Promise<void> {
    const drained = await this.agentController.waitForInFlightGuestOps(
      GUEST_WRITER_QUIESCE_TIMEOUT_MS,
    );
    if (!drained) {
      const msg =
        '仍有在途 Guest 写操作未在超时内结束，已中止工作区恢复并锁定 Agent 写入，请人工核对工作区后再解除';
      this.agentController.setRecoveryRequired(true, msg);
      if (!this.shuttingDown) {
        this.emitStateUpdate();
      }
      throw Object.assign(new Error(msg), { code: 'WRITERS_NOT_QUIESCENT' });
    }
  }

  /**
   * Unified Studio single-folder restore routed strictly through `WorkspaceCoordinator.executeRestore`
   * (P0-2/P0-3): holds `setRewindInProgress(true)`, verifies writer quiescence, persists `0o600` journal,
   * verifies post-restore diff, commits synchronized rewind directive / bumps `workspaceRevision`, and
   * schedules post-suppression FSEvents rescan.
   */
  private async executeSingleFolderRestore(
    grantId: string,
    snapshotId: string,
  ): Promise<{
    diff: WorkspaceRestoreResult['restoredTargets'][number]['diff'];
    undoSnapshotId: string;
    verified: boolean;
    workspaceRevision: number;
  }> {
    if (this.rewindBusy) {
      throw new Error('正在执行工作区恢复或时间轴倒带，请稍候');
    }
    if (this.workspaceCoordinator.isRecoveryRequired()) {
      throw new Error('工作区处于待恢复核对锁定状态，请先在时间轴核对工作区并手动解除写锁');
    }
    const grant = this.requireRwGrant(grantId);
    this.clearAutoFileCheckpointTimer();
    this.rewindBusy = true;
    this.suppressAutoFileCheckpointUntil = Date.now() + REWIND_FSEVENT_SUPPRESS_MS;
    this.agentController.setRewindInProgress(true);
    try {
      const res = await this.workspaceCoordinator.executeRestore({
        kind: 'single_folder',
        targets: [{ grantId: grant.id, snapshotId, mountName: grant.mountName }],
        ineligiblePolicy: 'fail_closed',
        assertWritersQuiescent: () => this.assertGuestWritersQuiescentForRestore(),
      });

      if (res.recoveryRequired || res.status === 'recovery_required') {
        const reason =
          res.journal.recoveryReason ??
          res.errorMessage ??
          '单目录快照恢复补偿失败，已锁定 Agent 写入，请人工核对工作区后解除锁定';
        this.agentController.setRecoveryRequired(true, reason);
        this.emitStateUpdate();
        throw new Error(reason);
      }

      if (!res.ok || res.status !== 'committed' || res.restoredTargets.length === 0) {
        this.syncFolderRadar();
        await this.folderRadar.refreshNowAsync(grant.id);
        await this.syncHudInfoToRunningVm();
        this.emitStateUpdate();
        throw new Error(res.errorMessage || '单目录快照恢复未完成，已保持原工作区或已自动回滚');
      }

      const restored = res.restoredTargets[0]!;
      const restoredSnap = this.timeMachine
        .listSnapshots(grant.id)
        .find((s) => s.snapshotId === restored.snapshotId);
      this.folderStore.recordSnapshot(
        grant.id,
        restored.snapshotId,
        restoredSnap?.createdAt ?? Date.now(),
      );
      this.lastCheckpointSnapshotByGrant.set(grant.id, restored.snapshotId);
      this.suppressAutoFileCheckpointUntil = Date.now() + REWIND_FSEVENT_SUPPRESS_MS;
      this.schedulePostSuppressionRescan();

      this.syncFolderRadar();
      await this.folderRadar.refreshNowAsync(grant.id);
      await this.syncHudInfoToRunningVm();

      this.agentController.commitRewind({
        targetCheckpointId: restored.snapshotId,
        targetSeq: this.agentController.getTimelineState().totalSteps,
        targetLabel: `快照还原 · ${grant.mountName}`,
        restoredMountNames: [grant.mountName],
      });
      this.setVmHandoffNotice(
        `↺ 已还原目录「${grant.mountName}」并同步递增工作区代次 — 等待 Agent 重新观察并确认`,
      );
      this.emitStateUpdate();
      return {
        diff: restored.diff,
        undoSnapshotId: restored.undoSnapshotId,
        verified: restored.verified,
        workspaceRevision: this.agentController.getWorkspaceRevision(),
      };
    } finally {
      this.agentController.setRewindInProgress(false);
      this.rewindBusy = false;
    }
  }

  /**
   * Stage 5B-UX (#315): Transactional "fork & switch" (`fork_and_switch`) and "switch branch"
   * (`switch_branch`) orchestrator. Strictly preserves the previous branch (auto-seals dirty files
   * before leaving, fail-closes on `unknown` diff), executes unified `WorkspaceCoordinator.executeRestore`
   * BEFORE activating the target branch in `ProcessTreeStore`, syncs radar/HUD/Agent rewind directive,
   * and optionally exits Process Tree mode cleanly back to full desktop.
   */
  async runProcessTreeBranchTransition(opts: {
    mode: 'fork_and_switch' | 'switch_branch';
    nodeId?: string;
    branchId?: string;
    label?: string;
    instruction?: string;
    returnToDesktop?: boolean;
  }): Promise<ProcessTreeBranchTransitionResult> {
    if (this.rewindBusy) {
      throw new Error('正在执行分支切换或时间轴倒带，请稍候');
    }
    this.clearAutoFileCheckpointTimer();
    this.rewindBusy = true;
    this.suppressAutoFileCheckpointUntil = Date.now() + REWIND_FSEVENT_SUPPRESS_MS;
    this.agentController.setRewindInProgress(true);
    try {
      const result = await executeProcessTreeBranchTransition({
        mode: opts.mode,
        ...(opts.nodeId ? { nodeId: opts.nodeId } : {}),
        ...(opts.branchId ? { branchId: opts.branchId } : {}),
        ...(opts.label ? { label: opts.label } : {}),
        ...(opts.instruction ? { instruction: opts.instruction } : {}),
        processTree: this.processTree,
        workspaceCoordinator: this.workspaceCoordinator,
        timeMachine: this.timeMachine,
        resolveGrant: (id) => this.folderStore.get(id),
        getActiveRwGrantIds: () =>
          this.folderStore
            .list()
            .filter((g) => g.enabled && g.mode === 'rw')
            .map((g) => g.id),
        inspectDirty: () => this.inspectDirtySharedFoldersSinceLastCheckpointAsync(),
        capturePreSwitchCheckpoint: (label, changedFileCount) =>
          this.workspaceCoordinator.runExclusive(async () => {
            const res = await this.executeCaptureTimelineCheckpoint('pre_rewind', label, {
              changedFileCount,
            });
            return res.checkpoint;
          }),
        assertWritersQuiescent: () => this.assertGuestWritersQuiescentForRestore(),
        onRecoveryRequired: (reason) => {
          this.agentController.setRecoveryRequired(true, reason);
          this.emitStateUpdate();
        },
        onTargetRestored: (grantId, snapshotId, timestamp) => {
          this.folderStore.recordSnapshot(grantId, snapshotId, timestamp);
          this.lastCheckpointSnapshotByGrant.set(grantId, snapshotId);
        },
        onCommitRewind: (info) => this.agentController.commitRewind(info),
      });

      this.suppressAutoFileCheckpointUntil = Date.now() + REWIND_FSEVENT_SUPPRESS_MS;
      this.schedulePostSuppressionRescan();

      if (result.restoredMountNames.length > 0) {
        this.syncFolderRadar();
        await this.folderRadar.refreshNowAsync();
        this.lastRadarRefreshAt = Date.now();
        await this.syncHudInfoToRunningVm();
      }

      const verb = result.mode === 'fork_and_switch' ? '🌿 已分叉并切到' : '▶ 已切到';
      const savedPart = result.autoSavedPreviousBranch
        ? `原「${result.previousBranchLabel}」未存改动已自动封存保留`
        : `原「${result.previousBranchLabel}」已保留随时可切回`;
      this.setVmHandoffNotice(
        `${verb}「${result.branch.label}」（${savedPart}；若虚拟机内开着旧文档窗口请留意刷新）`,
        11_000,
      );
      // Immediately notify any open Baton Ask Card so branch-drift warning reflects the new branch (Codex P1-2)
      this.batonAskCardHost.syncFromManager();

      if (opts.returnToDesktop) {
        this.setVmProcessTreeOpen(false);
      } else {
        this.emitStateUpdate();
      }
      return result;
    } catch (err) {
      this.syncFolderRadar();
      await this.folderRadar.refreshNowAsync().catch(() => {});
      this.lastRadarRefreshAt = Date.now();
      await this.syncHudInfoToRunningVm().catch(() => {});
      this.emitStateUpdate();
      throw err;
    } finally {
      this.agentController.setRewindInProgress(false);
      this.rewindBusy = false;
    }
  }

  /**
   * Executes a synchronized timeline rewind via unified `WorkspaceCoordinator.executeRestore` (P0-2/P0-3):
   * 1. Holds `setRewindInProgress(true)` and enforces Guest writer quiescence before mutating disk.
   * 2. Optionally captures a `pre_rewind` checkpoint when uncheckpointed dirty edits exist.
   * 3. Runs serialized multi-folder transactional restore with `0o600` journal, pre-pinned undo snapshots,
   *    reverse-order compensation on partial failure, and persistent `recovery_required` if compensation fails.
   * 4. Refuses to falsely report rewind success when all target folders are skipped (`skipped_only`).
   */
  async rewindToCheckpoint(
    checkpointId: string,
    instruction?: string,
  ): Promise<{ directive: VmRewindDirective; restoredMountNames: string[] }> {
    if (this.rewindBusy) {
      throw new Error('正在执行时间轴倒带，请稍候');
    }
    if (this.workspaceCoordinator.isRecoveryRequired()) {
      throw new Error('工作区处于待恢复核对锁定状态，请先核对工作区并点击解除写锁后再操作');
    }
    const target = this.agentController.getCheckpoint(checkpointId);
    if (!target) {
      throw new Error(`未找到目标检查点 (${checkpointId})`);
    }
    this.clearAutoFileCheckpointTimer();
    this.rewindBusy = true;
    this.suppressAutoFileCheckpointUntil = Date.now() + REWIND_FSEVENT_SUPPRESS_MS;
    this.agentController.setRewindInProgress(true);
    try {
      // Capture a pre_rewind checkpoint when RW folders have uncheckpointed dirty edits OR unknown diff status (Codex P1-3)
      if (target.sharedFolderSnapshots.length > 0 && target.trigger !== 'pre_rewind') {
        const preDirty = await this.inspectDirtySharedFoldersSinceLastCheckpointAsync();
        if (preDirty.dirty || preDirty.status === 'unknown') {
          const preLabel = preDirty.dirty
            ? formatFileChangeCheckpointLabel(preDirty.changes, '倒带前未存改动')
            : `倒带前状态未知安全备份（${preDirty.unknownGrants.map((u) => u.mountName).join('、') || '共享目录'}）`;
          await this.workspaceCoordinator
            .runExclusive(() =>
              this.executeCaptureTimelineCheckpoint('pre_rewind', preLabel, {
                changedFileCount: preDirty.totalChanged,
                hasUnknownFolders: preDirty.unknownGrants.length > 0,
              }),
            )
            .catch((err) => {
              if (this.workspaceCoordinator.isRecoveryRequired()) throw err;
            });
        }
      }

      const restoredMountNames: string[] = [];
      let skippedNotice = '';

      if (target.sharedFolderSnapshots.length === 0) {
        // Pure marker checkpoint (no attached folders): still enforce writer quiescence and honestly note zero file restore
        await this.assertGuestWritersQuiescentForRestore();
      } else {
        const res = await this.workspaceCoordinator.executeRestore({
          kind: 'timeline_rewind',
          checkpointId: target.checkpointId,
          targets: target.sharedFolderSnapshots.map((s) => ({
            grantId: s.grantId,
            snapshotId: s.snapshotId,
            mountName: s.mountName,
          })),
          ineligiblePolicy: 'skip_ineligible',
          assertWritersQuiescent: () => this.assertGuestWritersQuiescentForRestore(),
        });

        if (res.recoveryRequired || res.status === 'recovery_required') {
          const reason =
            res.journal.recoveryReason ??
            res.errorMessage ??
            '多目录倒带补偿失败，已锁定 Agent 写入，请人工核对工作区后解除锁定';
          this.agentController.setRecoveryRequired(true, reason);
          this.emitStateUpdate();
          throw new Error(reason);
        }

        if (res.status === 'skipped_only') {
          const skippedDesc = res.skippedTargets
            .map((s) => `${s.mountName}(${s.reason})`)
            .join('、');
          const msg =
            res.errorMessage ||
            `目标检查点绑定的所有目录均已跳过（${skippedDesc}），未执行任何文件恢复`;
          this.setVmHandoffNotice(`⚠️ ${msg}`);
          this.emitStateUpdate();
          throw new Error(msg);
        }

        if (!res.ok || res.status !== 'committed') {
          this.syncFolderRadar();
          await this.folderRadar.refreshNowAsync();
          this.lastRadarRefreshAt = Date.now();
          await this.syncHudInfoToRunningVm();
          this.emitStateUpdate();
          const compSuffix =
            res.compensatedGrantIds.length > 0
              ? `（已自动逆序回滚 ${res.compensatedGrantIds.length} 个已改动目录）`
              : '';
          throw new Error(`${res.errorMessage || '多目录时间轴倒带失败'}${compSuffix}`);
        }

        for (const restored of res.restoredTargets) {
          this.folderStore.recordSnapshot(restored.grantId, restored.snapshotId, target.timestamp);
          this.lastCheckpointSnapshotByGrant.set(restored.grantId, restored.snapshotId);
          restoredMountNames.push(restored.mountName);
        }

        if (res.skippedTargets.length > 0) {
          skippedNotice = `；已跳过：${res.skippedTargets.map((s) => s.mountName).join('、')}`;
        }
      }

      this.suppressAutoFileCheckpointUntil = Date.now() + REWIND_FSEVENT_SUPPRESS_MS;
      this.schedulePostSuppressionRescan();

      if (restoredMountNames.length > 0) {
        this.syncFolderRadar();
        await this.folderRadar.refreshNowAsync();
        this.lastRadarRefreshAt = Date.now();
        await this.syncHudInfoToRunningVm();
      }

      const directive = this.agentController.commitRewind({
        targetCheckpointId: target.checkpointId,
        targetSeq: target.seq,
        targetLabel: target.label,
        restoredMountNames,
        ...(instruction && instruction.trim() ? { instruction: instruction.trim() } : {}),
      });

      const mountSummary =
        restoredMountNames.length > 0
          ? `（已还原目录：${restoredMountNames.join('、')}${skippedNotice}）`
          : '（该检查点未绑定共享目录，仅同步 Agent 纠偏指令，未执行文件恢复）';
      this.setVmHandoffNotice(
        `↺ 已倒带至「${target.label}」${mountSummary} — 已锁定 Agent 等待观察并确认新代次`,
      );
      this.emitStateUpdate();
      return { directive, restoredMountNames };
    } finally {
      this.agentController.setRewindInProgress(false);
      this.rewindBusy = false;
    }
  }

  /**
   * Host-only explicit human recovery acknowledgment (P0-2/P0-3; ZERO MCP exposure):
   * clears persistent `recovery_required` in `WorkspaceCoordinator`'s `0o600` journal and unlocks
   * `VmAgentController` write gating once the user confirms the workspace state.
   */
  async acknowledgeWorkspaceRecovery(reason?: string): Promise<void> {
    await this.workspaceCoordinator.acknowledgeRecovery({
      acknowledgedBy: 'human',
      ...(reason ? { reason } : {}),
    });
    this.agentController.setRecoveryRequired(false);
    this.syncFolderRadar();
    await this.folderRadar.refreshNowAsync();
    this.lastRadarRefreshAt = Date.now();
    await this.syncHudInfoToRunningVm();
    this.setVmHandoffNotice('🔓 已完成人工工作区核对，已解除 Agent 恢复写锁');
    this.emitStateUpdate();
  }

  /**
   * P0-5 Honest 4-state trajectory recording control (`'off' | 'on' | 'pending_stop' | 'unknown'`):
   * - Turning OFF immediately stops local ingestion with `'pending_stop'`, then transitions to `'off'`
   *   ONLY after Guest confirms `recordingEnabled === false` (else `'unknown'` — NEVER lies that Guest stopped!).
   * - Turning ON transitions to `'on'` ONLY after Guest confirms `recordingEnabled === true` (else `'unknown'`).
   */
  async setTrajectoryRecording(enabled: boolean): Promise<VmTrajectoryRecordingStatus> {
    const target = Boolean(enabled);
    this.desiredRecordingEnabled = target;

    if (!target) {
      // Immediately stop local ingestion & display pending_stop while awaiting Guest confirmation
      this.agentController.setTrajectoryRecordingStatus('pending_stop');
      this.emitStateUpdate();

      // If VM is not running/paused, Guest process is not active so nothing can be recording
      if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
        this.agentController.setTrajectoryRecordingStatus('off');
        this.emitStateUpdate();
        return 'off';
      }

      const confirmed = await this.syncRecordingStateToGuest(false);
      const nextStatus: VmTrajectoryRecordingStatus = confirmed === 'off' ? 'off' : 'unknown';
      this.agentController.setTrajectoryRecordingStatus(nextStatus);
      this.emitStateUpdate();
      return nextStatus;
    }

    if (
      !this.vmProc ||
      (this.state !== 'running' && this.state !== 'paused') ||
      !this.agentController.getGuestState().connected
    ) {
      this.agentController.setTrajectoryRecordingStatus('unknown');
      this.emitStateUpdate();
      return 'unknown';
    }

    const confirmed = await this.syncRecordingStateToGuest(true);
    const nextStatus: VmTrajectoryRecordingStatus = confirmed === 'on' ? 'on' : 'unknown';
    this.agentController.setTrajectoryRecordingStatus(nextStatus);
    this.emitStateUpdate();
    return nextStatus;
  }

  private async syncGuestRecordingOnConnect(): Promise<void> {
    const confirmed = await this.syncRecordingStateToGuest(this.desiredRecordingEnabled);
    if (this.shuttingDown) return;
    if (confirmed === 'on' && this.desiredRecordingEnabled) {
      this.agentController.setTrajectoryRecordingStatus('on');
    } else if (confirmed === 'off' && !this.desiredRecordingEnabled) {
      this.agentController.setTrajectoryRecordingStatus('off');
    } else {
      // Disconnected, legacy Guest lacking RPC, or mismatched confirmation -> honest 'unknown'
      this.agentController.setTrajectoryRecordingStatus('unknown');
    }
    this.emitStateUpdate();
  }

  private async syncRecordingStateToGuest(enabled: boolean): Promise<'on' | 'off' | 'unknown'> {
    if (
      this.shuttingDown ||
      !this.vmProc ||
      (this.state !== 'running' && this.state !== 'paused') ||
      !this.agentController.getGuestState().connected
    ) {
      return 'unknown';
    }
    try {
      const res = await this.sendVmRpc(
        'vm.guest_rpc',
        {
          method: 'guest.set_trajectory_recording',
          params: { enabled, clearBuffer: !enabled },
          timeoutMs: 2_000,
        },
        4_000,
      );
      if (
        res &&
        res.ok !== false &&
        typeof res.recordingEnabled === 'boolean' &&
        res.recordingEnabled === enabled
      ) {
        return enabled ? 'on' : 'off';
      }
      return 'unknown';
    } catch {
      // Disconnected, timed out, or legacy Guest Agent lacking guest.set_trajectory_recording -> honest 'unknown'
      return 'unknown';
    }
  }

  async exportTrajectoryJsonlWithDialog(
    parentWindow?: BrowserWindow,
  ): Promise<{ ok: true; lineCount: number } | { ok: false; cancelled?: boolean; error?: string }> {
    const jsonl = this.agentController.exportTrajectoryJsonl({ includeThumbnails: false });
    if (!jsonl.trim()) {
      return { ok: false, error: '当前没有可导出的操作轨迹记录' };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const saveOpts = {
      title: '导出脱敏操作轨迹 JSONL（零宿主机路径、零密码、零密钥）',
      defaultPath: `batonpass-trajectory-${stamp}.jsonl`,
      filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
    };
    const picked =
      parentWindow && !parentWindow.isDestroyed()
        ? await dialog.showSaveDialog(parentWindow, saveOpts)
        : await dialog.showSaveDialog(saveOpts);
    if (picked.canceled || !picked.filePath) {
      return { ok: false, cancelled: true };
    }

    const absPath = path.resolve(picked.filePath);
    const assertRegularOrAbsent = () => {
      try {
        const existing = fs.lstatSync(absPath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          return '拒绝写入符号链接、目录或特殊设备文件';
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          return err instanceof Error ? err.message : String(err);
        }
      }
      return null;
    };
    const preErr = assertRegularOrAbsent();
    if (preErr) {
      return { ok: false, error: preErr };
    }

    const parentDir = path.dirname(absPath);
    const tmpPath = path.join(
      parentDir,
      `.batonpass-trace-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);
    let fd: number | null = null;
    try {
      fd = fs.openSync(tmpPath, flags, 0o600);
      fs.writeFileSync(fd, jsonl, 'utf8');
      if (typeof process.getuid === 'function') {
        fs.fchmodSync(fd, 0o600);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      const preRenameErr = assertRegularOrAbsent();
      if (preRenameErr) {
        try { fs.rmSync(tmpPath, { force: true }); } catch {}
        return { ok: false, error: preRenameErr };
      }
      fs.renameSync(tmpPath, absPath);
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const lineCount = jsonl.trim().split('\n').length;
    return { ok: true, lineCount };
  }

  private startTrajectoryPollLoop(): void {
    this.stopTrajectoryPollLoop();
    this.trajectoryPollTimer = setInterval(() => {
      void this.pollGuestTrajectoryOnce();
    }, 3_000);
    this.trajectoryPollTimer.unref?.();
  }

  private stopTrajectoryPollLoop(): void {
    if (this.trajectoryPollTimer) {
      clearInterval(this.trajectoryPollTimer);
      this.trajectoryPollTimer = null;
    }
    this.trajectoryPollInFlight = false;
  }

  private async pollGuestTrajectoryOnce(): Promise<void> {
    if (
      this.trajectoryPollInFlight ||
      this.shuttingDown ||
      this.guestTrajectoryRpcUnsupported ||
      !this.vmProc ||
      this.state !== 'running' ||
      this.vmHumanTakeover ||
      !this.agentController.getGuestState().connected ||
      this.agentController.getFloorSnapshot().state !== 'Agent' ||
      !this.agentController.getTimelineCounts().recordingEnabled
    ) {
      return;
    }
    this.trajectoryPollInFlight = true;
    try {
      const res = await this.sendVmRpc(
        'vm.guest_rpc',
        {
          method: 'guest.drain_trajectory',
          params: { clear: true },
          timeoutMs: 2_000,
        },
        4_000,
      );
      if (
        this.shuttingDown ||
        this.vmHumanTakeover ||
        this.agentController.getFloorSnapshot().state !== 'Agent'
      ) {
        return;
      }
      if (Array.isArray(res.events) && res.events.length > 0) {
        this.agentController.ingestGuestTrajectoryEvents(
          res.events as RawGuestTrajectoryEvent[],
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown method|method not found|unsupported|not implemented|unimplemented/i.test(msg)) {
        this.guestTrajectoryRpcUnsupported = true;
      }
    } finally {
      this.trajectoryPollInFlight = false;
    }
  }

  private requireRwGrant(id: string): SharedFolderGrant {
    const grant = this.folderStore.get(id);
    if (!grant) {
      throw new Error(`未找到文件夹授权记录 (${id})`);
    }
    if (!grant.enabled) {
      throw new Error(`目录「${grant.mountName}」当前已暂停共享（disabled），请先启用后再执行快照或恢复`);
    }
    if (grant.mode !== 'rw') {
      throw new Error(`目录「${grant.mountName}」当前为只读（RO），仅可读写（RW）目录支持快照与还原`);
    }
    return grant;
  }

  /** Opens or focuses the human-only trusted Host Collaboration Desk (M1–M3, ZERO MCP exposure). */
  async openCollabDeskWindow(): Promise<void> {
    await this.collabDeskHost.openWindow();
  }

  /** Gracefully stops folder watchers, running VM/install child process, and removes private UDS control dirs. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.vmHumanTakeover = false;
    this.vmHoverBrake = false;
    this.vmSpatialTool = 'none';
    this.membraneInboxMounted = false;
    this.pendingSpatialPayload = null;
    this.pendingMembraneHudPayload = null;
    this.clearAutoFileCheckpointTimer();
    this.clearSuppressRescanTimer();
    this.lastRadarRefreshAt = 0;
    this.lastRawFsEventAtByGrant.clear();
    this.lastCheckpointSnapshotByGrant.clear();
    this.stopTrajectoryPollLoop();
    this.setVmHandoffNotice(null);
    this.agentController.onVmStopped('shutdown');
    this.stewardHost.abortActiveRuns('shutdown');
    this.guestCallRouter.cancelAll('shutdown');
    this.batonAskManager.dispose();
    this.batonAskCardHost.destroy();
    this.collabDeskHost.destroy();
    try {
      await this.collabLandingService.dispose();
    } catch {}
    this.commitCardHost.destroy();
    try {
      this.coEditTracker.dispose();
    } catch {}
    try {
      this.folderRadar.stopAll();
    } catch {}
    try {
      this.timeMachine.dispose();
    } catch {}

    if (this.studioWindow && !this.studioWindow.isDestroyed()) {
      try {
        this.studioWindow.destroy();
      } catch {}
      this.studioWindow = null;
    }

    if (this.timelineWindow && !this.timelineWindow.isDestroyed()) {
      try {
        this.timelineWindow.destroy();
      } catch {}
      this.timelineWindow = null;
    }

    if (this.installProc && !this.installProc.killed) {
      this.installCancelled = true;
      try {
        this.installProc.kill('SIGTERM');
      } catch {}
      this.installProc = null;
    }

    if (this.vmProc) {
      const proc = this.vmProc;
      try {
        await this.sendVmRpc('vm.stop', { force: false }, 3000);
      } catch {}
      if (proc.exitCode === null && !proc.killed) {
        try {
          proc.kill('SIGTERM');
        } catch {}
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          timer.unref?.();
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (proc.exitCode === null && !proc.killed) {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }
      this.vmProc = null;
    }

    this.cleanupControlSockDir();
  }
}
