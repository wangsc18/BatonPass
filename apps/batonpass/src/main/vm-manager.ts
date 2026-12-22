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
  screen,
  shell,
  systemPreferences,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron';
import type {
  AgentSessionIdentity,
  FolderAccessMode,
  FolderChangeWatchItem,
  FolderHandoffBrief,
  ProcessTreeBranchDiffSummary,
  ProcessTreeNode,
  ProcessTreeState,
  SharedFolderGrant,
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
  ensureMembraneInboxDir,
  FolderGrantStore,
  HumanDecisionStore,
  ingestHostPathsIntoMembraneInbox,
  MEMBRANE_INBOX_MOUNT_NAME,
  ProcessTreeStore,
  resolveMembraneInboxDir,
  SharedFolderChangeRadar,
  VmDiskSnapshotManager,
  WorkspaceCoordinator,
  type FolderHandoffBuildInput,
  type RawGuestTrajectoryEvent,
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
import { VmCommitCardHost } from './vm-commit-card.js';
import { VmGuestCallRouter } from './vm-guest-call-router.js';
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
  isTimelineSenderAllowed,
  isVmStudioSenderAllowed,
  type InspectDirtySharedFoldersResult,
  matchVmConfigPreset,
  MAX_DISK_GB,
  MIN_DISK_GB,
  parseVmHostNdjsonLine,
  parseVmRpcResponseLine,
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
  /** Host-local visual card thumbnail toggle (default ON; decoupled from passive recordingEnabled, 0 MCP/JSONL exposure, #321). */
  private treeThumbnailsEnabled = true;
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
        if (ev.grant.mountName.toLowerCase() === MEMBRANE_INBOX_MOUNT_NAME.toLowerCase()) {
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
          console.error(
            '[batonpass:vm] failed to persist human_ask decision:',
            err instanceof Error ? err.message : err,
          );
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
        return {
          ok: false,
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
    return {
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
    // Mount enabled user shares + private RW `BatonPass Inbox` at boot via `--folders-json`
    // so macOS Guest mounts `/Volumes/My Shared Files` RW from boot second 0 (#249 Wave 3.5)
    const safeInboxDir = this.ensureMembraneInboxDirSafe();
    const initialFolders = buildInitialVmFolders(
      this.folderStore.toActiveVmShares(),
      safeInboxDir,
      MEMBRANE_INBOX_MOUNT_NAME,
    );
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

  /** Hot-syncs all active shared folder grants (plus `BatonPass Inbox`) to the running VM with zero restart. */
  async syncFoldersToRunningVm(): Promise<void> {
    if (!this.vmProc || (this.state !== 'running' && this.state !== 'paused')) {
      return;
    }
    const inboxDir = this.ensureMembraneInboxDirSafe();
    if (inboxDir) {
      this.membraneInboxMounted = true;
    }
    const folders = buildInitialVmFolders(
      this.folderStore.toActiveVmShares(),
      inboxDir,
      MEMBRANE_INBOX_MOUNT_NAME,
    );
    await this.sendVmRpc('vm.set_folders', { folders });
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
            for (const edit of handoffRes.delta.pinnedHumanEdits) {
              try {
                this.humanDecisionStore.recordDecision({
                  source: 'human_edit',
                  provenance: 'system_observed',
                  summary: edit,
                  branchId: pos.liveBranchId,
                  anchorNodeId: pos.liveHeadNodeId,
                  workspaceRevision: wsRev,
                  scope: 'this_branch',
                  status: 'confirmed',
                  evidence: `deltaVersion=${handoffRes.delta.deltaVersion}`,
                });
              } catch {}
            }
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

      this.setVmHandoffNotice(
        changed > 0
          ? `已交还并生成人类改动摘要（共享目录 ${changed} 处改动）— 等待 Agent 确认 ack_delta 或点【🤝 交接摘要】`
          : '已交还控制权并生成改动摘要（不抢宿主机焦点）— 等待 Agent 确认 ack_delta 后恢复写入',
      );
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
  } {
    const timeline = this.agentController.getTimelineState();
    const counts = this.agentController.getTimelineCounts();
    const guest = this.agentController.getGuestState();
    const workspaceRevision = timeline.workspaceRevision ?? counts.workspaceRevision;
    const processTree = this.buildSanitizedProcessTree();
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
              })
            : await this.processTree.compareNodesAsync({
                fromNodeId,
                toNodeId: rawTarget,
                timeMachine: this.timeMachine,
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

      default:
        return { ok: false, error: `Unknown Timeline action: "${action}"` };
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
    this.guestCallRouter.cancelAll('shutdown');
    this.batonAskManager.dispose();
    this.batonAskCardHost.destroy();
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
