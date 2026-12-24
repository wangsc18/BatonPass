/**
 * Wave 2 (#354): Host-Side Collaboration & Controlled Delivery Landing Service (`CollabLandingService`).
 *
 * Pure Node/TypeScript service (ZERO Electron imports) orchestrating:
 * - M0-6 `DurableOperationLog` (automatic startup reconciliation before opening writes + persistent target locks)
 * - M1 `HostCopySessionManager` (host-private editable copies in persistent dir, never `Caches`, handback via op-log, honest `unverified` handoff manifest)
 * - M2 `FileCandidateStore` & `FieldMergeEngine` (single-file candidate fork inside same authorized dir + field-level 3-way merge by `(visitId, companyId)`)
 * - M3 `DeliveryStagingManager` + `LoopbackTestSmtpServer` + `LoopbackDemoErpServer` (`127.0.0.1`-only controlled exits, frozen payloads, independent verification, reply-to-original mapper)
 * - Parallel Trial Pack (`materializeTrialWorkspace` / `resetTrialWorkspace` with real `.xlsx` via `writeTemplateWorkbook`)
 *
 * Security invariants:
 * - Strictly host-only (ZERO external MCP tool exposure; external Host MCP remains strictly 15 tools).
 * - Never touches Swift, VM binaries, or `~/Library/Caches` for persistent state.
 * - Never auto-resends outbound deliveries on startup crash recovery; ambiguous/incomplete dispatches
 *   are promoted to `unknown` / `indeterminate_locked` for read-only remote verification.
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  DeliveryEvidenceLevel,
  DeliveryExitManifest,
  DeliveryItemRecord,
  FileCandidateRecord,
  GroupedHumanDecisions,
  HandoffManifestItem,
  HandoffManifestRecord,
  HostCopySessionRecord,
  HumanDecisionRecord,
  IncomingReplyCandidate,
  OperationIntentRecord,
  OperationReconcileReport,
  OperationViewBackfillTarget,
  OutOfScopeExitChannelId,
  SharedFolderGrant,
  SpreadsheetIdentityKey,
  TemplateColumnMapping,
} from '@batonpass/protocol';
import {
  auditCleanWorkbook,
  backfillMultiNodeMergeView,
  BatonRelayStore,
  computeFileSha256,
  createLoopbackErpDispatchAdapter,
  createLoopbackErpVerificationClient,
  createLoopbackSmtpDispatchAdapter,
  createLoopbackSmtpVerificationClient,
  DEFAULT_USER_STATE_DIR,
  DEFAULT_VISIT_TEMPLATE_V1,
  DEFAULT_VISIT_TEMPLATE_V2,
  DeliveryStagingManager,
  DurableOperationLog,
  ensurePrivateUserDir,
  fetchLoopbackSmtpReplies,
  FieldMergeEngine,
  FileCandidateStore,
  FolderGrantStore,
  getExitManifest,
  HostCopySessionManager,
  HumanDecisionStore,
  isMultiNodeMergeIntent,
  LoopbackDemoErpServer,
  LoopbackTestSmtpServer,
  materializeTrialWorkspace,
  ProcessTreeStore,
  reconcileMultiNodeMergeRecovery,
  resetTrialWorkspace,
  TRIAL_TEMPLATE_V1,
  TRIAL_TEMPLATE_V2,
  verifyMultiNodeMergeIntent,
  writeTemplateWorkbook,
  type ApfsFolderTimeMachine,
  type CommitFieldCherryPickInput,
  type CommitHandbackOptions,
  type CreateMultiNodeMergeStartupVerifierOptions,
  type DeliveryAttachmentInput,
  type DeliveryMutationResult,
  type DesiredMountTable,
  type ErpDispatchAdapter,
  type ErpFaultMode,
  type ErpVerificationClient,
  type FieldConflictResolution,
  type FieldMergeCellSelector,
  type FieldMergePlan,
  type GrantValidityCheckResult,
  type IncomingReplyInput,
  type LoopbackDemoErpAddress,
  type LoopbackTestSmtpAddress,
  type MaterializedTrialWorkspace,
  type OperationLogFaultHooks,
  type OperationVerificationCheck,
  type SmtpDispatchAdapter,
  type SmtpVerificationClient,
  type TargetLockRecord,
  type TrialProblemSetId,
  type UpdateEmailItemPatch,
  type UpdateErpItemPatch,
} from '@batonpass/core';

export const DEFAULT_COLLAB_LANDING_STATE_DIR = path.join(DEFAULT_USER_STATE_DIR, 'collab-landing');
export const PARALLEL_BOUNDARY_NOTICE = '并行仅在宿主副本上成立，Guest 仍为整席互斥';
export const COLLAB_DESK_UI_URL = 'batonpass://ui/collab-desk.html';

export function isCollabDeskSenderAllowed(opts: {
  senderId: number | null;
  windowWebContentsId: number | null;
  isMainFrame: boolean;
  frameUrl: string;
}): boolean {
  if (opts.senderId === null || opts.windowWebContentsId === null) return false;
  if (opts.senderId !== opts.windowWebContentsId) return false;
  if (!opts.isMainFrame) return false;
  return opts.frameUrl.startsWith(COLLAB_DESK_UI_URL);
}

export interface CollabSharedFolderView {
  id: string;
  mountName: string;
  hostPath: string;
  readOnly: boolean;
  enabled: boolean;
}

export interface CollabBackgroundChangeView {
  observedAt: number;
  mountName: string;
  relativePath: string;
  eventType: string;
  notice: string;
}

export interface CollabTestServicesState {
  running: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpHttpUrl?: string;
  erpBaseUrl?: string;
  erpFaultMode: 'none' | ErpFaultMode;
  erpFaultBusinessId?: string;
}

export interface CollabTrialWorkspaceState {
  activeSetId?: TrialProblemSetId;
  workspaceDir?: string;
  manifestPath?: string;
  answerKeyPath?: string;
  files?: string[];
  sharedMountName?: string;
  relativeSubdir?: string;
}

/**
 * Host-path-free public summary of an M1 Host Copy session for inline Process Tree UI (`snapshot.vm`).
 * Strictly omits `sourceFilePath`, `privateCopyPath`, `demoTrialCopyPath`, and `stagingCopyPath`.
 */
export interface SanitizedHostCopySessionView {
  sessionId: string;
  branchId: string;
  fileName: string;
  targetLabel: string;
  scopeSummary: string;
  status: HostCopySessionRecord['status'];
  createdAt: number;
  updatedAt: number;
  hasDemoTrialCopy: boolean;
  committedTxId?: string;
  templateId?: string;
  lastPreviewChangedCells?: number;
  lastPreviewConflictCount?: number;
}

export function sanitizeHostCopySessionForUi(
  session: HostCopySessionRecord,
): SanitizedHostCopySessionView {
  const s = session as HostCopySessionRecord & {
    lastPreviewChangedCells?: number;
    lastPreviewConflictCount?: number;
  };
  return {
    sessionId: session.sessionId,
    branchId: session.branchId,
    fileName: path.basename(session.sourceFilePath),
    targetLabel: session.targetLabel,
    scopeSummary: session.scopeSummary,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    hasDemoTrialCopy: Boolean(session.demoTrialCopyPath),
    ...(session.committedTxId ? { committedTxId: session.committedTxId } : {}),
    ...(session.templateId ? { templateId: session.templateId } : {}),
    ...(typeof s.lastPreviewChangedCells === 'number'
      ? { lastPreviewChangedCells: s.lastPreviewChangedCells }
      : {}),
    ...(typeof s.lastPreviewConflictCount === 'number'
      ? { lastPreviewConflictCount: s.lastPreviewConflictCount }
      : {}),
  };
}

export interface CollabDeskStateSnapshot {
  reconcileReport: OperationReconcileReport | null;
  /** Target paths/refs currently locked under `indeterminate_locked` (matching `DurableOperationLog.getLockedTargets()`). */
  lockedTargets: string[];
  /** Detailed lock records for UI banner display (`reason`, `lockedByTxId`, `preservedCandidatePath`, `lockedAt`). */
  targetLocks: TargetLockRecord[];
  sharedFolders: CollabSharedFolderView[];
  backgroundLatestChange: CollabBackgroundChangeView | null;
  parallelBoundaryNotice: typeof PARALLEL_BOUNDARY_NOTICE;
  hostCopySessions: HostCopySessionRecord[];
  latestHandoffManifest: HandoffManifestRecord | null;
  fileCandidates: FileCandidateRecord[];
  lastMergePlan: FieldMergePlan | null;
  exitManifest: DeliveryExitManifest;
  testServices: CollabTestServicesState;
  deliveryItems: DeliveryItemRecord[];
  replyCandidates: IncomingReplyCandidate[];
  decisionGroups: GroupedHumanDecisions;
  trialWorkspace: CollabTrialWorkspaceState | null;
}

export interface CollabLandingServiceOptions {
  /** Persistent private state root (`0o700`, NEVER `Library/Caches`). Defaults to `~/.batonpass/collab-landing`. */
  stateDir?: string;
  /** Existing host stores (optional; standalone private stores are created under `stateDir` if omitted). */
  folderStore?: Pick<FolderGrantStore, 'list' | 'get'>;
  humanDecisionStore?: HumanDecisionStore;
  processTree?: ProcessTreeStore;
  relayStore?: BatonRelayStore;
  /** Optional `ApfsFolderTimeMachine` for sealing recovered multi-node merge snapshots on startup (Stage 7.3 P0-3). */
  timeMachine?: ApfsFolderTimeMachine;
  /** Optional unified `DesiredMountTable` so startup recovery unregisters & retires lingering Layer 3 merge slots. */
  mountTable?: DesiredMountTable;
  /** Optional extra authorized root directories (useful for headless E2E tests). */
  extraAuthorizedDirs?: string[];
  /** Injectable host app opener (e.g. `shell.openPath` in Electron main). */
  openPathFn?: (filePath: string) => Promise<string | void> | string | void;
  /** Injectable native file picker (e.g. `dialog.showOpenDialog` in Electron main). */
  pickFileFn?: (opts?: { defaultPath?: string; title?: string }) => Promise<string | null>;
  /** Injectable grant generation provider for pre-publish rechecks. */
  getGrantGeneration?: () => number;
  /** Injectable grant validity verifier. */
  verifyGrantValid?: (
    targetFilePath: string,
    expectedGrantGeneration?: number,
  ) => GrantValidityCheckResult;
  /** Injectable workspace revision provider. */
  getWorkspaceRevision?: () => number;
  /** Injectable fault hooks forwarded to `DurableOperationLog` for crash-recovery testing. */
  operationLogFaultHooks?: OperationLogFaultHooks;
  /** Optional custom read-only delivery verifier used during startup reconciliation. */
  verifyDeliveryOnStartup?: (
    intent: OperationIntentRecord,
  ) => Promise<OperationVerificationCheck> | OperationVerificationCheck;
  /** Optional retention window for sent email original versions in `DeliveryStagingManager`. */
  originalVersionRetentionMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** State-change notification hook (used by `CollabDeskHost` to push `batonpass:collab:state`). */
  onStateChanged?: (state: CollabDeskStateSnapshot) => void;
  /** Process-tree mutation hook (used by `VmManager` to refresh unified Process Tree canvas). */
  onProcessTreeChanged?: () => void;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((s) => s.trim());
  return out;
}

function resolveTemplateMapping(
  mappingObj?: unknown,
  templateId?: unknown,
): TemplateColumnMapping | undefined {
  if (
    mappingObj &&
    typeof mappingObj === 'object' &&
    !Array.isArray(mappingObj) &&
    typeof (mappingObj as TemplateColumnMapping).templateId === 'string' &&
    typeof (mappingObj as TemplateColumnMapping).headerToCanonical === 'object'
  ) {
    return mappingObj as TemplateColumnMapping;
  }
  const id = typeof templateId === 'string' ? templateId.trim().toLowerCase() : '';
  if (!id) return undefined;
  if (id === 'v1' || id === 'visit-template-v1' || id === 'trial-template-v1') {
    return id === 'trial-template-v1' ? TRIAL_TEMPLATE_V1 : DEFAULT_VISIT_TEMPLATE_V1;
  }
  if (id === 'v2' || id === 'visit-template-v2' || id === 'trial-template-v2') {
    return id === 'trial-template-v2' ? TRIAL_TEMPLATE_V2 : DEFAULT_VISIT_TEMPLATE_V2;
  }
  return undefined;
}

function canonicalRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  const target = canonicalRealPath(candidatePath);
  const root = canonicalRealPath(rootDir);
  const normTarget = process.platform === 'darwin' || process.platform === 'win32' ? target.toLowerCase() : target;
  const normRoot = process.platform === 'darwin' || process.platform === 'win32' ? root.toLowerCase() : root;
  const rel = path.relative(normRoot, normTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isValidTrialSetId(value: string | undefined): value is TrialProblemSetId {
  return value === 'set-a' || value === 'set-b' || value === 'set-c';
}

export class CollabLandingService {
  readonly stateDir: string;
  readonly operationLog: DurableOperationLog;
  readonly hostCopyManager: HostCopySessionManager;
  readonly fileCandidateStore: FileCandidateStore;
  readonly fieldMergeEngine: FieldMergeEngine;
  readonly deliveryManager: DeliveryStagingManager;
  readonly humanDecisionStore: HumanDecisionStore;
  readonly processTree: ProcessTreeStore;
  readonly relayStore: BatonRelayStore;

  private readonly folderStore?: Pick<FolderGrantStore, 'list' | 'get'>;
  private readonly timeMachine?: ApfsFolderTimeMachine;
  private readonly mountTable?: DesiredMountTable;
  private readonly extraAuthorizedDirs: string[];
  private readonly openPathFn?: (filePath: string) => Promise<string | void> | string | void;
  private readonly pickFileFn?: (opts?: {
    defaultPath?: string;
    title?: string;
  }) => Promise<string | null>;
  private readonly getGrantGenerationFn?: () => number;
  private readonly verifyGrantValidFn?: (
    targetFilePath: string,
    expectedGrantGeneration?: number,
  ) => GrantValidityCheckResult;
  private readonly getWorkspaceRevisionFn?: () => number;
  private readonly verifyDeliveryOnStartupFn?: (
    intent: OperationIntentRecord,
  ) => Promise<OperationVerificationCheck> | OperationVerificationCheck;
  private readonly now: () => number;
  private readonly onStateChanged?: (state: CollabDeskStateSnapshot) => void;
  private readonly onProcessTreeChanged?: () => void;

  private readonly fieldMergeStagingDir: string;
  private readonly trialWorkspacesDir: string;

  private reconcileReport: OperationReconcileReport | null = null;
  private reconcilePromise: Promise<OperationReconcileReport>;
  private backgroundLatestChange: CollabBackgroundChangeView | null = null;
  private latestHandoffManifest: HandoffManifestRecord | null = null;
  private lastMergePlan: FieldMergePlan | null = null;
  private readonly mergePlansById = new Map<string, FieldMergePlan>();
  private trialWorkspace: CollabTrialWorkspaceState | null = null;
  private readonly recordedDeliveryAnchorItemIds = new Set<string>();

  private smtpServer: LoopbackTestSmtpServer | null = null;
  private smtpAddress: LoopbackTestSmtpAddress | null = null;
  private erpServer: LoopbackDemoErpServer | null = null;
  private erpAddress: LoopbackDemoErpAddress | null = null;
  private erpFaultMode: 'none' | ErpFaultMode = 'none';
  private erpFaultBusinessId: string | undefined;
  private erpFaultMatchAttempt: number | undefined;
  private erpFaultDelayMs: number | undefined;
  private erpFaultOnce: boolean | undefined;
  private readonly ingestedReplyIds = new Set<string>();
  private activeTaskId: string | undefined;
  private disposed = false;

  constructor(opts: CollabLandingServiceOptions = {}) {
    this.stateDir = ensurePrivateUserDir(opts.stateDir ?? DEFAULT_COLLAB_LANDING_STATE_DIR);
    this.now = opts.now ?? (() => Date.now());
    this.folderStore = opts.folderStore;
    this.timeMachine = opts.timeMachine;
    this.mountTable = opts.mountTable;
    this.extraAuthorizedDirs = (opts.extraAuthorizedDirs ?? []).map((d) => path.resolve(d));
    this.openPathFn = opts.openPathFn;
    this.pickFileFn = opts.pickFileFn;
    this.getGrantGenerationFn = opts.getGrantGeneration;
    this.verifyGrantValidFn = opts.verifyGrantValid;
    this.getWorkspaceRevisionFn = opts.getWorkspaceRevision;
    this.verifyDeliveryOnStartupFn = opts.verifyDeliveryOnStartup;
    this.onStateChanged = opts.onStateChanged;
    this.onProcessTreeChanged = opts.onProcessTreeChanged;

    this.humanDecisionStore =
      opts.humanDecisionStore ??
      new HumanDecisionStore({
        storePath: path.join(this.stateDir, 'human-decisions.json'),
        now: this.now,
      });
    this.processTree =
      opts.processTree ??
      new ProcessTreeStore({
        storePath: path.join(this.stateDir, 'process-tree.json'),
        draftsDir: path.join(this.stateDir, 'process-tree-drafts'),
      });
    this.relayStore =
      opts.relayStore ??
      new BatonRelayStore({
        storePath: path.join(this.stateDir, 'baton-relays.json'),
        now: this.now,
      });

    this.operationLog = new DurableOperationLog({
      logDir: path.join(this.stateDir, 'operation-log'),
      now: this.now,
      ...(opts.operationLogFaultHooks ? { faultHooks: opts.operationLogFaultHooks } : {}),
    });

    this.hostCopyManager = new HostCopySessionManager({
      baseDir: path.join(this.stateDir, 'host-copies'),
      now: this.now,
    });

    this.fileCandidateStore = new FileCandidateStore({
      storePath: path.join(this.stateDir, 'file-candidates.json'),
      now: this.now,
    });

    this.fieldMergeEngine = new FieldMergeEngine({
      now: this.now,
    });

    this.fieldMergeStagingDir = ensurePrivateUserDir(
      path.join(this.stateDir, 'field-merge-staging'),
    );
    this.trialWorkspacesDir = ensurePrivateUserDir(
      path.join(this.stateDir, 'trial-workspaces'),
    );

    // Dynamic delegating adapters so test servers can start/stop without recreating DeliveryStagingManager
    const dynamicSmtpAdapter: SmtpDispatchAdapter = {
      sendMail: async (req) => {
        if (!this.smtpAddress) {
          throw new Error('127.0.0.1 测试邮件服务尚未启动，请先启动测试服务后再发送');
        }
        const liveAdapter = createLoopbackSmtpDispatchAdapter({
          host: this.smtpAddress.host,
          port: this.smtpAddress.smtpPort,
        });
        return await liveAdapter.sendMail(req);
      },
    };
    const dynamicSmtpVerifier: SmtpVerificationClient = {
      getInbox: async (recipient) => {
        if (!this.smtpAddress) {
          throw new Error('127.0.0.1 测试邮件服务尚未启动，无法独立读回收件箱');
        }
        const liveVerifier = createLoopbackSmtpVerificationClient(this.smtpAddress.httpBaseUrl);
        return await liveVerifier.getInbox(recipient);
      },
      getAttachment: async (messageId, index) => {
        if (!this.smtpAddress) {
          throw new Error('127.0.0.1 测试邮件服务尚未启动，无法独立读回附件');
        }
        const liveVerifier = createLoopbackSmtpVerificationClient(this.smtpAddress.httpBaseUrl);
        return await liveVerifier.getAttachment(messageId, index);
      },
    };
    const liveErpAdapter = createLoopbackErpDispatchAdapter();
    const dynamicErpAdapter: ErpDispatchAdapter = {
      writeVisit: async (req) => {
        if (!this.erpAddress) {
          throw new Error('127.0.0.1 演示 ERP 服务尚未启动，请先启动测试服务后再写入');
        }
        return await liveErpAdapter.writeVisit(req);
      },
    };
    const dynamicErpVerifier: ErpVerificationClient = {
      getVisitByBusinessId: async (businessId) => {
        if (!this.erpAddress) {
          throw new Error('127.0.0.1 演示 ERP 服务尚未启动，无法独立查回业务记录');
        }
        const liveVerifier = createLoopbackErpVerificationClient(this.erpAddress.baseUrl);
        return await liveVerifier.getVisitByBusinessId(businessId);
      },
    };

    this.deliveryManager = new DeliveryStagingManager({
      stagingDir: path.join(this.stateDir, 'delivery-staging'),
      operationLog: this.operationLog,
      attachmentAuditor: auditCleanWorkbook,
      smtpAdapter: dynamicSmtpAdapter,
      smtpVerifier: dynamicSmtpVerifier,
      erpAdapter: dynamicErpAdapter,
      erpVerifier: dynamicErpVerifier,
      ...(opts.originalVersionRetentionMs !== undefined
        ? { originalVersionRetentionMs: opts.originalVersionRetentionMs }
        : {}),
      now: this.now,
    });

    for (const existing of this.deliveryManager.listReplyCandidates()) {
      if (existing.replyMessageId) {
        this.ingestedReplyIds.add(existing.replyMessageId);
      }
    }

    // Automatically run startup reconciliation immediately on construction (Codex §2.1 Guardrail 2)
    this.reconcilePromise = this.runStartupReconcile();
  }

  /** Awaits the automatic startup reconciliation initiated during construction. */
  async waitForStartupReconcile(): Promise<OperationReconcileReport> {
    return await this.reconcilePromise;
  }

  /** Re-runs idempotent startup reconciliation on demand (safe to invoke multiple times). */
  async reconcileNow(): Promise<OperationReconcileReport> {
    await this.reconcilePromise.catch(() => {});
    this.reconcilePromise = this.runStartupReconcile();
    return await this.reconcilePromise;
  }

  private buildMultiNodeMergeRecoveryOptions(): CreateMultiNodeMergeStartupVerifierOptions {
    return {
      processTree: this.processTree,
      ...(this.timeMachine ? { timeMachine: this.timeMachine } : {}),
      humanDecisions: this.humanDecisionStore,
      ...(this.mountTable ? { mountTable: this.mountTable } : {}),
      ...(this.folderStore ? { resolveGrant: (id: string) => this.folderStore!.get(id) } : {}),
    };
  }

  private isMultiNodeBundleIntent(intent: OperationIntentRecord): boolean {
    if (isMultiNodeMergeIntent(intent)) return true;
    // Fail-closed recognition for directory-targeted `candidate_publish` bundles even if manifest was damaged/missing
    if (intent.kind === 'candidate_publish' && intent.candidatePath) {
      try {
        const candStat = fs.lstatSync(intent.candidatePath);
        if (!candStat.isSymbolicLink() && candStat.isDirectory()) {
          return true;
        }
      } catch {
        // Check targetRef below
      }
      try {
        const targetStat = fs.lstatSync(intent.targetRef);
        if (!targetStat.isSymbolicLink() && targetStat.isDirectory()) {
          return true;
        }
      } catch {
        // Fall through to single-file verifier
      }
    }
    return false;
  }

  private async runStartupReconcile(): Promise<OperationReconcileReport> {
    // Ensure any interrupted delivery item stuck in `intent_saved` is promoted to `unknown` (NEVER resent)
    try {
      this.deliveryManager.reconcileInterruptedDispatches();
    } catch {}

    const multiMergeOpts = this.buildMultiNodeMergeRecoveryOptions();
    const unsettled = this.operationLog.listIntents({ unsettledOnly: true });

    let report: OperationReconcileReport;
    if (unsettled.length > 0 && unsettled.every((intent) => this.isMultiNodeBundleIntent(intent))) {
      // Unified Stage 7.3 P0-3 path: delegate multi-node directory bundle recovery directly to core.
      report = await reconcileMultiNodeMergeRecovery({
        operationLog: this.operationLog,
        ...multiMergeOpts,
      });
    } else {
      report = await this.operationLog.reconcileOnStartup({
        verifyIntent: async (intent) => await this.verifyUnsettledIntent(intent, multiMergeOpts),
        backfillView: async (intent, view) =>
          await this.backfillReconciledView(intent, view, multiMergeOpts),
      });
    }

    this.reconcileReport = report;
    if (report.entries.some((entry) => entry.backfilledViews?.includes('process_tree'))) {
      this.onProcessTreeChanged?.();
    }
    this.emitStateChanged();
    return report;
  }

  private hasDecisionBackfilledForTx(txId: string): boolean {
    const marker = `txId=${txId}`;
    return this.humanDecisionStore
      .listDecisions({ includeRetracted: true })
      .some((d) => typeof d.evidence === 'string' && d.evidence.includes(marker));
  }

  private async verifyUnsettledIntent(
    intent: OperationIntentRecord,
    multiMergeOpts: CreateMultiNodeMergeStartupVerifierOptions,
  ): Promise<OperationVerificationCheck> {
    if (intent.kind === 'delivery_dispatch') {
      if (this.verifyDeliveryOnStartupFn) {
        return await this.verifyDeliveryOnStartupFn(intent);
      }
      // Strictly read-only inspection of persisted delivery staging state; NEVER resends!
      const matchingItem = this.deliveryManager
        .listItems()
        .find(
          (item) =>
            item.itemId === intent.targetRef ||
            (intent.externalRef &&
              (item.email?.messageId === intent.externalRef ||
                `${item.erp?.businessId}:${item.erp?.idempotencyKey}` ===
                  intent.externalRef)),
        );
      if (matchingItem?.status === 'verified') {
        return {
          remoteReceipt: {
            status: 'confirmed_exists',
            evidence: matchingItem.verificationEvidence ?? `verified:${matchingItem.itemId}`,
          },
          alreadyBackfilledViews: ['delivery_manifest'],
        };
      }
      // If a live test server is already running, perform read-only remote verification without resending
      if (matchingItem && ((matchingItem.channel === 'test_smtp_host_adapter' && this.smtpAddress) || (matchingItem.channel === 'demo_erp_host_adapter' && this.erpAddress))) {
        try {
          const check = await this.deliveryManager.verifyDeliveryItem(matchingItem.itemId);
          if (check.verified) {
            return {
              remoteReceipt: {
                status: 'confirmed_exists',
                evidence: check.summary,
              },
              alreadyBackfilledViews: ['delivery_manifest'],
            };
          }
        } catch {}
      }
      return {
        effect: 'indeterminate',
        remoteReceipt: {
          status: 'unknown',
          evidence: 'startup_remote_lookup_unconfirmed',
        },
        reason:
          '外发意图未终结且重启时无法确认远端回执，已锁定该交付项并严禁自动重发；请启动测试服务后执行只读「查回执」核对。',
      };
    }

    // Stage 7.3 P0-3: Multi-node merge directory bundle recovery uses the unified core verifier.
    if (this.isMultiNodeBundleIntent(intent)) {
      return verifyMultiNodeMergeIntent(intent, multiMergeOpts);
    }

    // Single-file mutating operations (`host_edit_handback` | `field_cherrypick` | single-file `candidate_publish`):
    // Inspect live target SHA-256 against `oldValueDigest` and `candidateValueDigest`.
    let observedTargetDigest: string | null = null;
    try {
      observedTargetDigest = computeFileSha256(intent.targetRef);
    } catch {
      return {
        effect: 'indeterminate',
        reason: `无法读取目标文件摘要进行启动核对：${intent.targetRef}`,
        ...(intent.candidatePath ? { preservedCandidatePath: intent.candidatePath } : {}),
      };
    }

    const alreadyBackfilledViews: OperationViewBackfillTarget[] = [];
    if (
      intent.viewsToBackfill.includes('human_decisions') &&
      this.hasDecisionBackfilledForTx(intent.txId)
    ) {
      alreadyBackfilledViews.push('human_decisions');
    }
    if (intent.viewsToBackfill.includes('host_copy_session')) {
      const sess = this.hostCopyManager
        .listSessions()
        .find((s) => s.committedTxId === intent.txId && s.status === 'committed');
      if (sess) {
        alreadyBackfilledViews.push('host_copy_session');
      }
    }

    return {
      observedTargetDigest,
      alreadyBackfilledViews,
      ...(intent.candidatePath ? { preservedCandidatePath: intent.candidatePath } : {}),
    };
  }

  private async backfillReconciledView(
    intent: OperationIntentRecord,
    view: OperationViewBackfillTarget,
    multiMergeOpts: CreateMultiNodeMergeStartupVerifierOptions,
  ): Promise<{ backfilled: boolean; evidence?: string }> {
    if (this.isMultiNodeBundleIntent(intent)) {
      return await backfillMultiNodeMergeView(intent, view, multiMergeOpts);
    }
    if (view === 'human_decisions') {
      if (this.hasDecisionBackfilledForTx(intent.txId)) {
        return { backfilled: true, evidence: `already_present:txId=${intent.txId}` };
      }
      const pos = this.processTree.getPositions();
      const firstObj = intent.selectedObjects?.[0];
      const objectId = firstObj ? `${firstObj.visitId}:${firstObj.companyId}` : undefined;
      const fieldsDesc =
        firstObj?.fields && firstObj.fields.length > 0 ? firstObj.fields.join(', ') : undefined;
      const source = intent.kind === 'field_cherrypick' ? 'human_cherrypick' : 'human_edit';
      const summary =
        intent.kind === 'field_cherrypick'
          ? `启动恢复补齐局部带回决定（${objectId ?? path.basename(intent.targetRef)}${fieldsDesc ? ` · ${fieldsDesc}` : ''}）`
          : `启动恢复补齐宿主副本交还决定（${path.basename(intent.targetRef)}）`;
      const rec = this.humanDecisionStore.recordDecision({
        source,
        provenance: 'human_verified',
        summary,
        ...(objectId ? { objectId } : {}),
        ...(this.activeTaskId ? { taskId: this.activeTaskId } : {}),
        branchId: pos.liveBranchId,
        anchorNodeId: pos.liveHeadNodeId,
        ...(intent.expectedWorkspaceRevision !== undefined
          ? { workspaceRevision: intent.expectedWorkspaceRevision }
          : {}),
        scope: 'this_task',
        status: 'confirmed',
        reason: 'reconciled_on_startup',
        evidence: `txId=${intent.txId}${intent.decisionRef ? `;decisionRef=${intent.decisionRef}` : ''}`,
      });
      return { backfilled: true, evidence: `decisionId=${rec.decisionId}` };
    }
    return { backfilled: true, evidence: `backfilled:${view}:${intent.txId}` };
  }

  /** Records the latest verifiable background filesystem change from VM shared folders (M1). */
  recordBackgroundSharedFolderChange(ev: {
    mountName: string;
    relativePath: string;
    eventType: string;
    observedAt?: number;
  }): void {
    const observedAt = ev.observedAt ?? this.now();
    this.backgroundLatestChange = {
      observedAt,
      mountName: ev.mountName,
      relativePath: ev.relativePath,
      eventType: ev.eventType,
      notice: `后台最近可核实变化：${ev.mountName}/${ev.relativePath}（${ev.eventType}）`,
    };
    this.emitStateChanged();
  }

  getSharedFolders(): CollabSharedFolderView[] {
    const grants: SharedFolderGrant[] = this.folderStore ? this.folderStore.list() : [];
    return grants.map((g) => ({
      id: g.id,
      mountName: g.mountName,
      hostPath: g.hostPath,
      readOnly: g.mode === 'ro',
      enabled: g.enabled,
    }));
  }

  getAuthorizedRootDirs(): string[] {
    const roots: string[] = [];
    for (const g of this.getSharedFolders()) {
      if (g.enabled) {
        roots.push(g.hostPath);
      }
    }
    if (this.trialWorkspace?.workspaceDir) {
      roots.push(this.trialWorkspace.workspaceDir);
    }
    for (const extra of this.extraAuthorizedDirs) {
      roots.push(extra);
    }
    return roots;
  }

  private assertAuthorizedWorkbookPath(filePath: string, requireWritable = false): string {
    const resolved = path.resolve(filePath);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      throw new Error(`工作簿文件不存在或不可访问：${resolved}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`拒绝访问符号链接或非普通文件：${resolved}`);
    }

    // Check enabled shared folders first
    const grants = this.getSharedFolders().filter((g) => g.enabled);
    for (const g of grants) {
      if (isPathInsideDir(resolved, g.hostPath)) {
        if (requireWritable && g.readOnly) {
          throw new Error(`目录「${g.mountName}」当前为只读（RO），拒绝写入或在该目录创建候选文件`);
        }
        return canonicalRealPath(g.hostPath);
      }
    }

    // Check active trial workspace
    if (this.trialWorkspace?.workspaceDir && isPathInsideDir(resolved, this.trialWorkspace.workspaceDir)) {
      return canonicalRealPath(this.trialWorkspace.workspaceDir);
    }

    // Check injected extra authorized directories (for headless tests)
    for (const extra of this.extraAuthorizedDirs) {
      if (isPathInsideDir(resolved, extra)) {
        return canonicalRealPath(extra);
      }
    }

    throw new Error(
      `文件不在已授权共享目录或已初始化的试验目录内，已拒绝访问：${path.basename(resolved)}`,
    );
  }

  private verifyTargetGrant(
    targetFilePath: string,
    expectedGrantGeneration?: number,
  ): GrantValidityCheckResult {
    if (this.verifyGrantValidFn) {
      return this.verifyGrantValidFn(targetFilePath, expectedGrantGeneration);
    }
    if (
      expectedGrantGeneration !== undefined &&
      this.getGrantGenerationFn &&
      this.getGrantGenerationFn() !== expectedGrantGeneration
    ) {
      return { valid: false, reason: '共享目录授权代次已变化，旧批准失效' };
    }
    try {
      this.assertAuthorizedWorkbookPath(targetFilePath, true);
      return { valid: true };
    } catch (err) {
      return { valid: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  getTestServicesState(): CollabTestServicesState {
    return {
      running: Boolean(this.smtpAddress && this.erpAddress),
      ...(this.smtpAddress
        ? {
            smtpHost: this.smtpAddress.host,
            smtpPort: this.smtpAddress.smtpPort,
            smtpHttpUrl: this.smtpAddress.httpBaseUrl,
          }
        : {}),
      ...(this.erpAddress ? { erpBaseUrl: this.erpAddress.baseUrl } : {}),
      erpFaultMode: this.erpFaultMode,
      ...(this.erpFaultBusinessId ? { erpFaultBusinessId: this.erpFaultBusinessId } : {}),
    };
  }

  getExitManifestView(): DeliveryExitManifest {
    return getExitManifest({
      ...(this.smtpAddress
        ? { smtpEndpoint: `smtp://${this.smtpAddress.host}:${this.smtpAddress.smtpPort}` }
        : {}),
      ...(this.erpAddress ? { erpEndpoint: this.erpAddress.baseUrl } : {}),
    });
  }

  getState(opts?: { taskId?: string; branchId?: string }): CollabDeskStateSnapshot {
    const pos = this.processTree.getPositions();
    const branchId = opts?.branchId ?? pos.liveBranchId;
    const taskId = opts?.taskId ?? this.activeTaskId;
    const decisionGroups = this.humanDecisionStore.getGroupedForContext({
      branchId,
      ...(taskId ? { taskId } : {}),
      includePermanent: true,
      now: this.now(),
      limit: 32,
    });

    return {
      reconcileReport: this.reconcileReport,
      lockedTargets: this.operationLog.getLockedTargets(),
      targetLocks: this.operationLog.listTargetLocks(),
      sharedFolders: this.getSharedFolders(),
      backgroundLatestChange: this.backgroundLatestChange,
      parallelBoundaryNotice: PARALLEL_BOUNDARY_NOTICE,
      hostCopySessions: this.hostCopyManager.listSessions(),
      latestHandoffManifest: this.latestHandoffManifest,
      fileCandidates: this.fileCandidateStore.listCandidates({ includeArchived: true }),
      lastMergePlan: this.lastMergePlan,
      exitManifest: this.getExitManifestView(),
      testServices: this.getTestServicesState(),
      deliveryItems: this.deliveryManager.listItems(),
      replyCandidates: this.deliveryManager.listReplyCandidates(),
      decisionGroups,
      trialWorkspace: this.trialWorkspace ? { ...this.trialWorkspace } : null,
    };
  }

  /** Expose running test servers for read-only inspection in E2E tests. */
  getRunningTestServers(): {
    smtpServer: LoopbackTestSmtpServer | null;
    smtpAddress: LoopbackTestSmtpAddress | null;
    erpServer: LoopbackDemoErpServer | null;
    erpAddress: LoopbackDemoErpAddress | null;
  } {
    return {
      smtpServer: this.smtpServer,
      smtpAddress: this.smtpAddress,
      erpServer: this.erpServer,
      erpAddress: this.erpAddress,
    };
  }

  getActiveHostCopySession(): HostCopySessionRecord | null {
    const sessions = this.hostCopyManager.listSessions();
    const active = sessions.filter(
      (s) => s.status !== 'committed' && s.status !== 'discarded',
    );
    if (active.length === 0) return null;
    active.sort((a, b) => b.updatedAt - a.updatedAt);
    return active[0] ?? null;
  }

  getActiveHostCopySessionPublic(): SanitizedHostCopySessionView | null {
    const active = this.getActiveHostCopySession();
    return active ? sanitizeHostCopySessionForUi(active) : null;
  }

  private resolveDefaultTrialDir(
    setId: TrialProblemSetId,
    usePrivateDir = false,
  ): { targetDir: string; sharedMountName?: string; relativeSubdir?: string } {
    if (!usePrivateDir) {
      const rwGrants = this.getSharedFolders().filter((g) => g.enabled && !g.readOnly);
      for (const grant of rwGrants) {
        try {
          const st = fs.lstatSync(grant.hostPath);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            const subdir = `trial-${setId}`;
            return {
              targetDir: path.join(grant.hostPath, subdir),
              sharedMountName: grant.mountName,
              relativeSubdir: subdir,
            };
          }
        } catch {
          // Skip unavailable folder root
        }
      }
    }
    return {
      targetDir: path.join(this.trialWorkspacesDir, setId),
    };
  }

  private notifyProcessTreeChanged(): void {
    if (this.disposed || !this.onProcessTreeChanged) return;
    try {
      this.onProcessTreeChanged();
    } catch {}
  }

  private recordDeliveryAnchorIfVerified(item: DeliveryItemRecord | undefined): unknown {
    if (!item || item.status !== 'verified') return null;
    if (this.recordedDeliveryAnchorItemIds.has(item.itemId)) return null;
    try {
      const channelLabel =
        item.channel === 'test_smtp_host_adapter'
          ? '测试邮件'
          : item.channel === 'demo_erp_host_adapter'
            ? '演示 ERP'
            : item.channel;
      const anchorNode = this.processTree.recordHostActionNode({
        nodeRole: 'delivery_anchor',
        trigger: 'delivery',
        label: `已核实交付 · ${item.companyId} (${channelLabel})`,
        mergeSummary: item.verificationEvidence
          ? `${channelLabel} 核验通过（${item.visitId} / ${item.companyId}）：${item.verificationEvidence}`
          : `${channelLabel} 核验通过（${item.visitId} / ${item.companyId}）`,
        humanVerified: true,
        timestamp: this.now(),
      });
      this.recordedDeliveryAnchorItemIds.add(item.itemId);
      this.notifyProcessTreeChanged();
      return anchorNode;
    } catch {
      return null;
    }
  }

  private emitStateChanged(): void {
    if (this.disposed || !this.onStateChanged) return;
    try {
      this.onStateChanged(this.getState());
    } catch {}
  }

  async startTestServices(opts?: {
    smtpPort?: number;
    httpPort?: number;
    erpPort?: number;
  }): Promise<CollabTestServicesState> {
    if (!this.smtpServer) {
      this.smtpServer = new LoopbackTestSmtpServer({
        host: '127.0.0.1',
        smtpPort: opts?.smtpPort ?? 0,
        httpPort: opts?.httpPort ?? 0,
      });
      this.smtpAddress = await this.smtpServer.start();
    }
    if (!this.erpServer) {
      this.erpServer = new LoopbackDemoErpServer({
        host: '127.0.0.1',
        port: opts?.erpPort ?? 0,
      });
      this.erpAddress = await this.erpServer.start();
      this.applyStoredErpFaultRule();
    }
    this.emitStateChanged();
    return this.getTestServicesState();
  }

  async stopTestServices(): Promise<CollabTestServicesState> {
    const smtp = this.smtpServer;
    const erp = this.erpServer;
    this.smtpServer = null;
    this.smtpAddress = null;
    this.erpServer = null;
    this.erpAddress = null;
    await Promise.allSettled([smtp?.close(), erp?.close()]);
    this.emitStateChanged();
    return this.getTestServicesState();
  }

  private applyStoredErpFaultRule(): void {
    if (!this.erpServer) return;
    if (this.erpFaultMode === 'none') {
      this.erpServer.clearFaultRule();
    } else {
      this.erpServer.setFaultRule({
        mode: this.erpFaultMode,
        ...(this.erpFaultBusinessId ? { businessId: this.erpFaultBusinessId } : {}),
        ...(this.erpFaultMatchAttempt !== undefined ? { matchAttempt: this.erpFaultMatchAttempt } : {}),
        ...(this.erpFaultDelayMs !== undefined ? { delayMs: this.erpFaultDelayMs } : {}),
        ...(this.erpFaultOnce !== undefined ? { once: this.erpFaultOnce } : {}),
      });
    }
  }

  setErpFaultRule(opts: {
    mode: 'none' | ErpFaultMode;
    businessId?: string;
    matchAttempt?: number;
    delayMs?: number;
    once?: boolean;
  }): CollabTestServicesState {
    this.erpFaultMode = opts.mode;
    this.erpFaultBusinessId = opts.mode === 'none' ? undefined : opts.businessId;
    this.erpFaultMatchAttempt = opts.mode === 'none' ? undefined : opts.matchAttempt;
    this.erpFaultDelayMs = opts.mode === 'none' ? undefined : opts.delayMs;
    this.erpFaultOnce = opts.mode === 'none' ? undefined : opts.once;
    this.applyStoredErpFaultRule();
    this.emitStateChanged();
    return this.getTestServicesState();
  }

  /**
   * Unified IPC & headless dispatcher covering all 32 actions in Wave 2 contract (#354).
   * Always waits for startup reconciliation before running any operation.
   */
  async handleInvoke(req: Record<string, unknown> | null): Promise<Record<string, unknown>> {
    await this.reconcilePromise;
    const action = typeof req?.action === 'string' ? req.action.trim() : '';
    if (!action) {
      return { ok: false, code: 'INVALID_ACTION', error: 'Missing collab desk action' };
    }

    try {
      switch (action) {
        case 'get_state': {
          const taskId = asString(req?.taskId);
          const branchId = asString(req?.branchId);
          const state = this.getState({
            ...(taskId ? { taskId } : {}),
            ...(branchId ? { branchId } : {}),
          });
          return { ok: true, state };
        }

        case 'unlock_target': {
          const targetRef = asString(req?.targetRef);
          const resolutionNote = asString(req?.resolutionNote) ?? '人工核对两版后解除写锁';
          if (!targetRef) {
            return { ok: false, code: 'INVALID_INPUT', error: 'targetRef is required' };
          }
          const result = this.operationLog.unlockTargetAfterHumanResolution(
            targetRef,
            resolutionNote,
          );
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, result, state };
        }

        case 'pick_workbook_file': {
          if (!this.pickFileFn) {
            return { ok: false, code: 'PICKER_UNAVAILABLE', error: '当前环境未挂载系统文件选择器' };
          }
          const defaultPath = asString(req?.defaultPath) ?? this.getAuthorizedRootDirs()[0];
          const title = asString(req?.title);
          const picked = await this.pickFileFn(
            defaultPath || title
              ? {
                  ...(defaultPath ? { defaultPath } : {}),
                  ...(title ? { title } : {}),
                }
              : undefined,
          );
          if (!picked) {
            return { ok: true, cancelled: true, filePath: null };
          }
          return { ok: true, cancelled: false, filePath: picked };
        }

        // ---------------- M1: Host-Private Copy & Handoff Manifest ----------------

        case 'm1_create_host_copy': {
          const sourceFilePath = asString(req?.sourceFilePath);
          if (!sourceFilePath) {
            return { ok: false, code: 'INVALID_INPUT', error: 'sourceFilePath is required' };
          }
          this.assertAuthorizedWorkbookPath(sourceFilePath, false);
          const taskId = asString(req?.taskId);
          if (taskId) this.activeTaskId = taskId;
          const branchId = asString(req?.branchId) ?? this.processTree.getPositions().liveBranchId;
          const session = this.hostCopyManager.createEditableCopy({
            ...(asString(req?.sessionId) ? { sessionId: asString(req?.sessionId) } : {}),
            ...(taskId ? { taskId } : {}),
            branchId,
            sourceFilePath,
            ...(asString(req?.targetLabel) ? { targetLabel: asString(req?.targetLabel) } : {}),
            ...(asString(req?.scopeSummary) ? { scopeSummary: asString(req?.scopeSummary) } : {}),
            ...(asString(req?.templateId) ? { templateId: asString(req?.templateId) } : {}),
          });
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, session, state };
        }

        case 'm1_open_host_copy': {
          const sessionId = asString(req?.sessionId);
          if (!sessionId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'sessionId is required' };
          }
          const session = this.hostCopyManager.getSession(sessionId);
          if (!session) {
            return { ok: false, code: 'SESSION_NOT_FOUND', error: `未找到宿主副本会话：${sessionId}` };
          }
          const targetPath =
            req?.useDemoTrialCopy === true && session.demoTrialCopyPath
              ? session.demoTrialCopyPath
              : session.privateCopyPath;
          if (this.openPathFn) {
            const errMsg = await this.openPathFn(targetPath);
            if (typeof errMsg === 'string' && errMsg.trim()) {
              return { ok: false, code: 'OPEN_FAILED', error: errMsg.trim() };
            }
          }
          return { ok: true, openedPath: targetPath, state: this.getState() };
        }

        case 'm1_create_demo_trial_copy': {
          const sessionId = asString(req?.sessionId);
          if (!sessionId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'sessionId is required' };
          }
          const result = this.hostCopyManager.createDemoTrialCopy(sessionId);
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, result, state };
        }

        case 'm1_preview_handback': {
          const sessionId = asString(req?.sessionId);
          if (!sessionId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'sessionId is required' };
          }
          const mapping = resolveTemplateMapping(req?.mapping, req?.templateId);
          const preview = this.hostCopyManager.previewHandbackDiff(sessionId, {
            ...(mapping ? { mapping } : {}),
            ...(typeof req?.strictMapping === 'boolean' ? { strictMapping: req.strictMapping } : {}),
          });
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, preview, state };
        }

        case 'm1_commit_handback': {
          const sessionId = asString(req?.sessionId);
          if (!sessionId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'sessionId is required' };
          }
          const session = this.hostCopyManager.getSession(sessionId);
          if (!session) {
            return { ok: false, code: 'SESSION_NOT_FOUND', error: `未找到宿主副本会话：${sessionId}` };
          }
          const mapping = resolveTemplateMapping(req?.mapping, req?.templateId);
          const expectedGrantGeneration =
            asNumber(req?.expectedGrantGeneration) ?? this.getGrantGenerationFn?.();
          const expectedWorkspaceRevision =
            asNumber(req?.expectedWorkspaceRevision) ?? this.getWorkspaceRevisionFn?.();
          const deferDecisionBackfill = req?.deferDecisionBackfill === true;

          const commitOpts: CommitHandbackOptions = {
            ...(asString(req?.txId) ? { txId: asString(req?.txId) } : {}),
            operationLog: this.operationLog,
            ...(mapping ? { mapping } : {}),
            ...(typeof req?.strictMapping === 'boolean' ? { strictMapping: req.strictMapping } : {}),
            ...(expectedGrantGeneration !== undefined ? { expectedGrantGeneration } : {}),
            ...(expectedWorkspaceRevision !== undefined ? { expectedWorkspaceRevision } : {}),
            verifyGrantValid: (gen) => this.verifyTargetGrant(session.sourceFilePath, gen),
            ...(asString(req?.reason) ? { reason: asString(req?.reason) } : {}),
            ...(asString(req?.decisionSummary)
              ? { decisionSummary: asString(req?.decisionSummary) }
              : {}),
            ...(req?.forceOverwriteAfterConflictReview === true
              ? { forceOverwriteAfterConflictReview: true }
              : {}),
            ...(deferDecisionBackfill
              ? { deferDecisionBackfill: true }
              : {
                  recordHumanDecision: (payload) => {
                    const rec = this.humanDecisionStore.recordDecision({
                      source: payload.source,
                      provenance: 'human_verified',
                      summary: payload.summary,
                      ...(payload.targetObject ? { targetObject: payload.targetObject } : {}),
                      ...(payload.objectId ? { objectId: payload.objectId } : {}),
                      ...(payload.value ? { value: payload.value } : {}),
                      ...(payload.taskId ? { taskId: payload.taskId } : {}),
                      branchId: payload.branchId,
                      anchorNodeId: this.processTree.getPositions().liveHeadNodeId,
                      ...(payload.workspaceRevision !== undefined
                        ? { workspaceRevision: payload.workspaceRevision }
                        : {}),
                      scope: payload.scope,
                      status: 'confirmed',
                      reason: payload.reason,
                      evidence: payload.evidence,
                    });
                    return { decisionId: rec.decisionId };
                  },
                }),
            ...(typeof req?.beforePrePublishRecheck === 'function'
              ? { beforePrePublishRecheck: req.beforePrePublishRecheck as () => void }
              : {}),
            ...(typeof req?.crashHook === 'function'
              ? { crashHook: req.crashHook as CommitHandbackOptions['crashHook'] }
              : {}),
          };

          const result = this.hostCopyManager.commitHandback(sessionId, commitOpts);
          let treeNode: unknown = null;
          if (result.status === 'committed') {
            try {
              const fileName = path.basename(session.sourceFilePath);
              const reasonText = asString(req?.reason);
              const changedCells = result.diffs.length;
              const summaryText = reasonText
                ? `${session.targetLabel}（${fileName} · ${reasonText}）`
                : result.humanSummary ||
                  (changedCells > 0
                    ? `${session.targetLabel}（${fileName} · 已核验写回 ${changedCells} 处改动）`
                    : `${session.targetLabel}（${fileName} · 已读回核验写回）`);
              treeNode = this.processTree.recordHostActionNode({
                branchId: session.branchId,
                nodeRole: 'host_edit_handback',
                trigger: 'host_copy_handback',
                label: `宿主修改交还 · ${fileName}`,
                mergeSummary: summaryText,
                humanVerified: true,
                timestamp: this.now(),
              });
              this.notifyProcessTreeChanged();
            } catch {
              // Never fail a committed handback if optional tree anchor recording fails
            }
          }
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, result, ...(treeNode ? { treeNode } : {}), state };
        }

        case 'm1_discard_host_copy': {
          const sessionId = asString(req?.sessionId);
          if (!sessionId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'sessionId is required' };
          }
          const session = this.hostCopyManager.discardSession(sessionId);
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, session, state };
        }

        case 'm1_build_handoff_manifest': {
          const branchId = asString(req?.branchId) ?? this.processTree.getPositions().liveBranchId;
          const taskId = asString(req?.taskId) ?? this.activeTaskId;
          if (taskId) this.activeTaskId = taskId;
          const fromHarness = asString(req?.fromHarness) ?? 'current-harness';
          const toHarness = asString(req?.toHarness);
          const batonId = asString(req?.batonId);

          const groupedDecisions = this.humanDecisionStore.getGroupedForContext({
            branchId,
            ...(taskId ? { taskId } : {}),
            includePermanent: true,
            now: this.now(),
            limit: 32,
          });

          let items: HandoffManifestItem[];
          if (Array.isArray(req?.items)) {
            items = req.items as HandoffManifestItem[];
          } else {
            items = [];
            for (const f of this.getSharedFolders()) {
              if (!f.enabled) continue;
              items.push({
                itemId: `folder:${f.id}`,
                label: `共享目录「${f.mountName}」（${f.readOnly ? 'RO' : 'RW'}）`,
                kind: 'file',
                state: 'allowed',
                reason: '已授权共享给虚拟机，不代表新伙伴已读取',
              });
            }
            for (const s of this.hostCopyManager.listSessions()) {
              items.push({
                itemId: `copy:${s.sessionId}`,
                label: `${s.targetLabel}（${path.basename(s.sourceFilePath)}）`,
                kind: 'file',
                state: s.status === 'committed' ? 'delivered' : 'not_delivered',
                versionRef: s.baselineDigest.slice(0, 12),
                reason:
                  s.status === 'committed'
                    ? '已写回共享源文件并经读回核验'
                    : `当前状态 ${s.status}，尚未写回共享源文件`,
              });
            }
            for (const dec of groupedDecisions.verifiedConfirmed) {
              items.push({
                itemId: `decision:${dec.decisionId}`,
                label: dec.summary,
                kind: 'decision',
                state: 'delivered',
                reason: dec.reason ?? `provenance=${dec.provenance}, status=${dec.status}`,
              });
            }
            if (items.length === 0) {
              items.push({
                itemId: 'context:workspace',
                label: '当前工作区上下文',
                kind: 'context',
                state: 'unknown',
                reason: '尚无已核实的交付记录',
              });
            }
          }

          const manifest = this.hostCopyManager.buildHandoffManifest({
            ...(taskId ? { taskId } : {}),
            ...(batonId ? { batonId } : {}),
            branchId,
            fromHarness,
            ...(toHarness ? { toHarness } : {}),
            items,
            groupedDecisions,
            ...(asStringArray(req?.observedEdits) ? { observedEdits: asStringArray(req?.observedEdits) } : {}),
            ...(asStringArray(req?.attentionItems) ? { attentionItems: asStringArray(req?.attentionItems) } : {}),
            ...(asStringArray(req?.gaps) ? { gaps: asStringArray(req?.gaps) } : {}),
            includeManagerSessions: true,
            now: this.now(),
          });
          this.latestHandoffManifest = manifest;
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, manifest, state };
        }

        // ---------------- M2: Single-File Candidate & Field-Level 3-Way Merge ----------------

        case 'm2_create_candidate': {
          const sourceFilePath = asString(req?.sourceFilePath);
          const declaredPremise = asString(req?.declaredPremise);
          if (!sourceFilePath || !declaredPremise) {
            return {
              ok: false,
              code: 'INVALID_INPUT',
              error: 'sourceFilePath and declaredPremise are required',
            };
          }
          const authorizedRootDir = this.assertAuthorizedWorkbookPath(sourceFilePath, true);
          const taskId = asString(req?.taskId) ?? this.activeTaskId;
          if (taskId) this.activeTaskId = taskId;
          const branchId = asString(req?.branchId) ?? this.processTree.getPositions().liveBranchId;
          const creator = asString(req?.creator) ?? 'host-user';
          const creatorIdentityStatus =
            req?.creatorIdentityStatus === 'unverified' ? 'unverified' : 'host_user';

          const candidate = this.fileCandidateStore.createFileCandidate({
            ...(asString(req?.candidateId) ? { candidateId: asString(req?.candidateId) } : {}),
            ...(taskId ? { taskId } : {}),
            branchId,
            sourceFilePath,
            ...(asString(req?.candidateFileName)
              ? { candidateFileName: asString(req?.candidateFileName) }
              : {}),
            ...(asString(req?.candidateLabel)
              ? { candidateLabel: asString(req?.candidateLabel) }
              : {}),
            authorizedRootDir,
            declaredPremise,
            ...(asString(req?.inputVersionRef)
              ? { inputVersionRef: asString(req?.inputVersionRef) }
              : {}),
            creator,
            creatorIdentityStatus,
          });
          let treeBranch: unknown = null;
          let treeNode: unknown = null;
          try {
            const candidateDisplayLabel =
              asString(req?.candidateLabel) ?? candidate.candidateFileName;
            const explicitBaseNodeId =
              asString(req?.baseNodeId) ??
              asString(req?.nodeId) ??
              this.processTree.getPositions().liveHeadNodeId ??
              undefined;
            if (explicitBaseNodeId && this.processTree.getNode(explicitBaseNodeId)) {
              const created = this.processTree.recordExploreSlotBranch({
                baseNodeId: explicitBaseNodeId,
                label: candidateDisplayLabel,
                premise: declaredPremise,
                slotId: candidate.candidateId,
                exploreMode: 'single_file_candidate',
                rootNodeLabel: `单文件候选 · ${candidateDisplayLabel}`,
                note: declaredPremise,
                timestamp: this.now(),
              });
              treeBranch = created.branch;
              treeNode = created.rootNode;
            } else {
              treeNode = this.processTree.recordHostActionNode({
                branchId,
                nodeRole: 'explore_slot',
                trigger: 'explore_slot',
                label: `单文件候选 · ${candidateDisplayLabel}`,
                note: declaredPremise,
                slotId: candidate.candidateId,
                timestamp: this.now(),
              });
            }
            this.notifyProcessTreeChanged();
          } catch {
            // Optional Process Tree projection must not block candidate creation
          }
          const state = this.getState();
          this.emitStateChanged();
          return {
            ok: true,
            candidate,
            ...(treeBranch ? { treeBranch } : {}),
            ...(treeNode ? { treeNode } : {}),
            state,
          };
        }

        case 'm2_compare_candidates': {
          const sourceFilePath = asString(req?.sourceFilePath);
          if (!sourceFilePath) {
            return { ok: false, code: 'INVALID_INPUT', error: 'sourceFilePath is required' };
          }
          const requestedIds = asStringArray(req?.candidateIds);
          const candidateIds =
            requestedIds && requestedIds.length > 0
              ? requestedIds
              : this.fileCandidateStore
                  .listCandidates({ sourceFilePath: path.resolve(sourceFilePath), includeArchived: false })
                  .map((c) => c.candidateId);
          const comparison = this.fileCandidateStore.buildSideBySideComparison(
            sourceFilePath,
            candidateIds,
            {
              ...(asString(req?.sourceDeclaredPremise)
                ? { sourceDeclaredPremise: asString(req?.sourceDeclaredPremise) }
                : {}),
              ...(asString(req?.sourceInputVersionRef)
                ? { sourceInputVersionRef: asString(req?.sourceInputVersionRef) }
                : {}),
              ...(asString(req?.sourceLabel) ? { sourceLabel: asString(req?.sourceLabel) } : {}),
            },
          );
          return { ok: true, comparison, state: this.getState() };
        }

        case 'm2_archive_candidate': {
          const candidateId = asString(req?.candidateId);
          if (!candidateId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'candidateId is required' };
          }
          const candidate =
            req?.restore === true
              ? this.fileCandidateStore.restoreCandidate(candidateId)
              : this.fileCandidateStore.archiveCandidate(candidateId, asString(req?.rejectedReason));
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, candidate, state };
        }

        case 'm2_plan_field_merge': {
          const baseFilePath = asString(req?.baseFilePath);
          const targetFilePath = asString(req?.targetFilePath);
          const sourceFilePath = asString(req?.sourceFilePath);
          const selectedCells = Array.isArray(req?.selectedCells)
            ? (req.selectedCells as FieldMergeCellSelector[])
            : [];
          if (!baseFilePath || !targetFilePath || !sourceFilePath || selectedCells.length === 0) {
            return {
              ok: false,
              code: 'INVALID_INPUT',
              error: 'baseFilePath, targetFilePath, sourceFilePath, and non-empty selectedCells are required',
            };
          }
          const branchId = asString(req?.branchId) ?? this.processTree.getPositions().liveBranchId;
          const taskId = asString(req?.taskId) ?? this.activeTaskId;
          const grouped = this.humanDecisionStore.getGroupedForContext({
            branchId,
            ...(taskId ? { taskId } : {}),
            includePermanent: true,
            now: this.now(),
            limit: 32,
          });
          const explicitDecisions = Array.isArray(req?.activeDecisions)
            ? (req.activeDecisions as HumanDecisionRecord[])
            : [];
          const activeDecisions = [...grouped.verifiedConfirmed, ...explicitDecisions];

          const baseMapping = resolveTemplateMapping(
            req?.baseMapping,
            req?.baseTemplateId ?? req?.baseTemplate,
          );
          const targetMapping = resolveTemplateMapping(
            req?.targetMapping,
            req?.targetTemplateId ?? req?.targetTemplate,
          );
          const sourceMapping = resolveTemplateMapping(
            req?.sourceMapping,
            req?.sourceTemplateId ?? req?.sourceTemplate,
          );
          const outputMapping = resolveTemplateMapping(
            req?.outputMapping,
            req?.outputTemplateId ?? req?.outputTemplate,
          );

          const plan = this.fieldMergeEngine.planFieldCherryPick({
            ...(asString(req?.mergeId) ? { mergeId: asString(req?.mergeId) } : {}),
            baseFilePath,
            targetFilePath,
            sourceFilePath,
            selectedCells,
            ...(baseMapping ? { baseMapping } : {}),
            ...(targetMapping ? { targetMapping } : {}),
            ...(sourceMapping ? { sourceMapping } : {}),
            ...(outputMapping ? { outputMapping } : {}),
            ...(typeof req?.strictMapping === 'boolean' ? { strictMapping: req.strictMapping } : {}),
            activeDecisions,
            privateStagingDir: this.fieldMergeStagingDir,
            ...(req?.conflictResolutions && typeof req.conflictResolutions === 'object'
              ? {
                  conflictResolutions: req.conflictResolutions as Record<
                    string,
                    FieldConflictResolution
                  >,
                }
              : {}),
          });

          this.lastMergePlan = plan;
          this.mergePlansById.set(plan.mergeId, plan);
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, plan, state };
        }

        case 'm2_commit_field_merge': {
          const mergeId = asString(req?.mergeId);
          const plan: FieldMergePlan | undefined =
            (req?.plan && typeof req.plan === 'object' ? (req.plan as FieldMergePlan) : undefined) ??
            (mergeId ? this.mergePlansById.get(mergeId) : this.lastMergePlan ?? undefined);
          if (!plan) {
            return {
              ok: false,
              code: 'INVALID_PLAN',
              error: '未找到待提交的字段合并计划，请先执行预览',
            };
          }
          const branchId = asString(req?.branchId) ?? this.processTree.getPositions().liveBranchId;
          const taskId = asString(req?.taskId) ?? this.activeTaskId;
          const approvalGrantGeneration =
            asNumber(req?.approvalGrantGeneration) ?? this.getGrantGenerationFn?.();
          const expectedWorkspaceRevision =
            asNumber(req?.expectedWorkspaceRevision) ?? this.getWorkspaceRevisionFn?.();
          const deferDecisionBackfill = req?.deferDecisionBackfill === true;

          const commitInput: CommitFieldCherryPickInput = {
            plan,
            approvedAt: asNumber(req?.approvedAt) ?? this.now(),
            ...(approvalGrantGeneration !== undefined ? { approvalGrantGeneration } : {}),
            ...(expectedWorkspaceRevision !== undefined ? { expectedWorkspaceRevision } : {}),
            ...(req?.conflictResolutions && typeof req.conflictResolutions === 'object'
              ? {
                  conflictResolutions: req.conflictResolutions as Record<
                    string,
                    FieldConflictResolution
                  >,
                }
              : {}),
            ...(Array.isArray(req?.approvedSelection)
              ? { approvedSelection: req.approvedSelection as FieldMergeCellSelector[] }
              : {}),
            operationLog: this.operationLog,
            verifyGrantValid: (gen) => this.verifyTargetGrant(plan.targetFilePath, gen),
            branchId,
            ...(taskId ? { taskId } : {}),
            ...(asString(req?.reason) ? { reason: asString(req?.reason) } : {}),
            ...(deferDecisionBackfill
              ? { deferDecisionBackfill: true }
              : {
                  recordHumanDecision: (payload) => {
                    const rec = this.humanDecisionStore.recordDecision({
                      source: payload.source,
                      provenance: 'human_verified',
                      summary: payload.summary,
                      ...(payload.targetObject ? { targetObject: payload.targetObject } : {}),
                      ...(payload.objectId ? { objectId: payload.objectId } : {}),
                      ...(payload.value ? { value: payload.value } : {}),
                      ...(payload.taskId ? { taskId: payload.taskId } : {}),
                      branchId: payload.branchId,
                      anchorNodeId: this.processTree.getPositions().liveHeadNodeId,
                      ...(payload.workspaceRevision !== undefined
                        ? { workspaceRevision: payload.workspaceRevision }
                        : {}),
                      scope: payload.scope,
                      status: 'confirmed',
                      reason: payload.reason,
                      evidence: payload.evidence,
                    });
                    return { decisionId: rec.decisionId };
                  },
                }),
            ...(typeof req?.beforePrePublishRecheck === 'function'
              ? { beforePrePublishRecheck: req.beforePrePublishRecheck as () => void }
              : {}),
            ...(typeof req?.crashHook === 'function'
              ? { crashHook: req.crashHook as CommitFieldCherryPickInput['crashHook'] }
              : {}),
          };

          const result = this.fieldMergeEngine.commitFieldCherryPick(commitInput);
          let treeNode: unknown = null;
          if (result.status === 'committed') {
            try {
              const fileName = path.basename(plan.targetFilePath);
              const mergeParentNodeIds = asStringArray(req?.mergeParentNodeIds);
              const reasonText = asString(req?.reason);
              const appliedCount = result.appliedItems.length;
              const summaryText = reasonText
                ? `${fileName} · 应用 ${appliedCount} 项字段改动（${reasonText}）`
                : `${fileName} · 应用 ${appliedCount} 项字段改动并读回核验`;
              if (mergeParentNodeIds && mergeParentNodeIds.length >= 2) {
                treeNode = this.processTree.recordMergeNode({
                  targetBranchId: branchId,
                  mergeParentNodeIds,
                  label: `字段择优合并 · ${fileName}`,
                  mergeSummary: summaryText,
                  humanVerified: true,
                  timestamp: this.now(),
                });
              } else {
                treeNode = this.processTree.recordHostActionNode({
                  branchId,
                  nodeRole: 'host_edit_handback',
                  trigger: 'merge',
                  label: `字段择优合并 · ${fileName}`,
                  mergeSummary: summaryText,
                  humanVerified: true,
                  timestamp: this.now(),
                });
              }
              this.notifyProcessTreeChanged();
            } catch {
              // Never fail a committed field merge if optional tree recording fails
            }
          }
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, result, ...(treeNode ? { treeNode } : {}), state };
        }

        // ---------------- M3: Controlled Exits, Test Services & Reply-to-Original ----------------

        case 'm3_start_test_services': {
          const testServices = await this.startTestServices({
            ...(asNumber(req?.smtpPort) !== undefined ? { smtpPort: asNumber(req?.smtpPort) } : {}),
            ...(asNumber(req?.httpPort) !== undefined ? { httpPort: asNumber(req?.httpPort) } : {}),
            ...(asNumber(req?.erpPort) !== undefined ? { erpPort: asNumber(req?.erpPort) } : {}),
          });
          const state = this.getState();
          return { ok: true, testServices, exitManifest: state.exitManifest, state };
        }

        case 'm3_stop_test_services': {
          const testServices = await this.stopTestServices();
          const state = this.getState();
          return { ok: true, testServices, exitManifest: state.exitManifest, state };
        }

        case 'm3_set_erp_fault': {
          const rawMode = asString(req?.mode) ?? 'none';
          const mode: 'none' | ErpFaultMode =
            rawMode === 'commit_then_timeout' || rawMode === 'reject_before_commit'
              ? rawMode
              : 'none';
          const testServices = this.setErpFaultRule({
            mode,
            ...(asString(req?.businessId) ? { businessId: asString(req?.businessId) } : {}),
            ...(asNumber(req?.matchAttempt) !== undefined
              ? { matchAttempt: asNumber(req?.matchAttempt) }
              : {}),
            ...(asNumber(req?.delayMs) !== undefined ? { delayMs: asNumber(req?.delayMs) } : {}),
            ...(typeof req?.once === 'boolean' ? { once: req.once } : {}),
          });
          return { ok: true, testServices, state: this.getState() };
        }

        case 'm3_stage_email': {
          const batchId = asString(req?.batchId) ?? 'batch-default';
          const companyId = asString(req?.companyId);
          const visitId = asString(req?.visitId);
          const envelopeFrom = asString(req?.envelopeFrom) ?? 'coordinator@batonpass.example.test';
          const envelopeToRaw = req?.envelopeTo;
          const envelopeTo = Array.isArray(envelopeToRaw)
            ? (asStringArray(envelopeToRaw) ?? [])
            : typeof envelopeToRaw === 'string'
              ? envelopeToRaw
                  .split(/[,;\s]+/)
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [];
          const subject = asString(req?.subject);
          const bodyText = typeof req?.bodyText === 'string' ? req.bodyText : '';
          const evidenceLevel = (asString(req?.evidenceLevel) ??
            'independently_verified') as DeliveryEvidenceLevel;
          if (!companyId || !visitId || envelopeTo.length === 0 || !subject) {
            return {
              ok: false,
              code: 'INVALID_INPUT',
              error: 'companyId, visitId, envelopeTo, and subject are required for m3_stage_email',
            };
          }
          let attachments: DeliveryAttachmentInput[] = Array.isArray(req?.attachments)
            ? (req.attachments as DeliveryAttachmentInput[])
            : [];
          const singleAttachmentPath = asString(req?.attachmentPath);
          if (attachments.length === 0 && singleAttachmentPath) {
            const allowedFields = asStringArray(req?.allowedFields) ?? [
              'visitId',
              'companyId',
              'companyName',
              'arrivalTime',
              'walkingSegment',
              'address',
              'notes',
              'quoteAmount',
              'quoteQuarter',
            ];
            const pageToObjectMap =
              req?.pageToObjectMap &&
              typeof req.pageToObjectMap === 'object' &&
              !Array.isArray(req.pageToObjectMap)
                ? (req.pageToObjectMap as Record<string, SpreadsheetIdentityKey>)
                : undefined;
            attachments = [
              {
                filename: asString(req?.attachmentFilename) ?? path.basename(singleAttachmentPath),
                contentType:
                  asString(req?.attachmentContentType) ??
                  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                sourcePath: singleAttachmentPath,
                companyId: asString(req?.attachmentCompanyId) ?? companyId,
                allowedFields,
                ...(pageToObjectMap ? { pageToObjectMap } : {}),
              },
            ];
          }
          const item = this.deliveryManager.stageEmailItem({
            ...(asString(req?.itemId) ? { itemId: asString(req?.itemId) } : {}),
            batchId,
            companyId,
            visitId,
            evidenceLevel,
            ...(asString(req?.evidenceNotes) ? { evidenceNotes: asString(req?.evidenceNotes) } : {}),
            envelopeFrom,
            envelopeTo,
            ...(asStringArray(req?.cc) ? { cc: asStringArray(req?.cc) } : {}),
            ...(asStringArray(req?.bcc) ? { bcc: asStringArray(req?.bcc) } : {}),
            subject,
            bodyText,
            ...(asString(req?.messageId) ? { messageId: asString(req?.messageId) } : {}),
            attachments,
            ...(req?.sharedDependencyDigests && typeof req.sharedDependencyDigests === 'object'
              ? { sharedDependencyDigests: req.sharedDependencyDigests as Record<string, string> }
              : {}),
          });
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, item, state };
        }

        case 'm3_update_email': {
          const itemId = asString(req?.itemId);
          if (!itemId || !req?.patch || typeof req.patch !== 'object') {
            return { ok: false, code: 'INVALID_INPUT', error: 'itemId and patch are required' };
          }
          const result: DeliveryMutationResult = this.deliveryManager.updateEmailItem(
            itemId,
            req.patch as UpdateEmailItemPatch,
          );
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, result, state };
        }

        case 'm3_stage_erp': {
          const batchId = asString(req?.batchId) ?? 'batch-default';
          const companyId = asString(req?.companyId);
          const visitId = asString(req?.visitId);
          const businessId = asString(req?.businessId) ?? visitId;
          const environment = asString(req?.environment) ?? 'demo-loopback';
          const endpointUrl =
            asString(req?.endpointUrl) ??
            (this.erpAddress ? `${this.erpAddress.baseUrl}/api/visits` : undefined);
          const evidenceLevel = (asString(req?.evidenceLevel) ??
            'independently_verified') as DeliveryEvidenceLevel;
          const fieldsToWrite =
            req?.fieldsToWrite && typeof req.fieldsToWrite === 'object' && !Array.isArray(req.fieldsToWrite)
              ? (req.fieldsToWrite as Record<string, string>)
              : null;
          if (!companyId || !visitId || !businessId || !endpointUrl || !fieldsToWrite) {
            return {
              ok: false,
              code: 'INVALID_INPUT',
              error: 'companyId, visitId, endpointUrl (or running demo ERP), and fieldsToWrite are required',
            };
          }
          const item = this.deliveryManager.stageErpItem({
            ...(asString(req?.itemId) ? { itemId: asString(req?.itemId) } : {}),
            batchId,
            companyId,
            visitId,
            evidenceLevel,
            ...(asString(req?.evidenceNotes) ? { evidenceNotes: asString(req?.evidenceNotes) } : {}),
            environment,
            endpointUrl,
            businessId,
            ...(asString(req?.idempotencyKey)
              ? { idempotencyKey: asString(req?.idempotencyKey) }
              : {}),
            ...(asString(req?.targetRecordVersion)
              ? { targetRecordVersion: asString(req?.targetRecordVersion) }
              : {}),
            fieldsToWrite,
            ...(req?.sharedDependencyDigests && typeof req.sharedDependencyDigests === 'object'
              ? { sharedDependencyDigests: req.sharedDependencyDigests as Record<string, string> }
              : {}),
          });
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, item, state };
        }

        case 'm3_update_erp': {
          const itemId = asString(req?.itemId);
          if (!itemId || !req?.patch || typeof req.patch !== 'object') {
            return { ok: false, code: 'INVALID_INPUT', error: 'itemId and patch are required' };
          }
          const result: DeliveryMutationResult = this.deliveryManager.updateErpItem(
            itemId,
            req.patch as UpdateErpItemPatch,
          );
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, result, state };
        }

        case 'm3_update_shared_dependencies': {
          const updates =
            req?.updates && typeof req.updates === 'object' && !Array.isArray(req.updates)
              ? (req.updates as Record<string, string>)
              : null;
          if (!updates) {
            return { ok: false, code: 'INVALID_INPUT', error: 'updates object is required' };
          }
          const report = this.deliveryManager.updateSharedDependencies(updates);
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, report, state };
        }

        case 'm3_record_out_of_scope': {
          const batchId = asString(req?.batchId) ?? 'batch-default';
          const channel = asString(req?.channel) as OutOfScopeExitChannelId | undefined;
          const companyId = asString(req?.companyId) ?? 'unknown-company';
          const visitId = asString(req?.visitId) ?? 'unknown-visit';
          if (!channel) {
            return { ok: false, code: 'INVALID_INPUT', error: 'channel is required' };
          }
          const item = this.deliveryManager.recordOutOfScopeAction({
            ...(asString(req?.itemId) ? { itemId: asString(req?.itemId) } : {}),
            batchId,
            channel,
            companyId,
            visitId,
            ...(asString(req?.evidenceLevel)
              ? { evidenceLevel: asString(req?.evidenceLevel) as DeliveryEvidenceLevel }
              : {}),
            ...(asString(req?.evidenceNotes) ? { evidenceNotes: asString(req?.evidenceNotes) } : {}),
            ...(asString(req?.description) ? { description: asString(req?.description) } : {}),
          });
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, item, state };
        }

        case 'm3_preview_item': {
          const itemId = asString(req?.itemId);
          if (!itemId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'itemId is required' };
          }
          const preview = this.deliveryManager.previewItem(itemId);
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, preview, state };
        }

        case 'm3_approve_item': {
          const itemId = asString(req?.itemId);
          if (!itemId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'itemId is required' };
          }
          const scopeSummary = asString(req?.scopeSummary) ?? '人工逐项核对确认冻结载荷';
          const grantGeneration = asNumber(req?.grantGeneration) ?? this.getGrantGenerationFn?.();
          const item = this.deliveryManager.approveItem(itemId, {
            scopeSummary,
            ...(asString(req?.expectedPayloadSha256)
              ? { expectedPayloadSha256: asString(req?.expectedPayloadSha256) }
              : {}),
            ...(grantGeneration !== undefined ? { grantGeneration } : {}),
            ...(req?.explicitOverrideUnverified === true
              ? { explicitOverrideUnverified: true }
              : {}),
          });
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, item, state };
        }

        case 'm3_batch_approve_verified': {
          const firstPreviewedBatch = this.deliveryManager
            .listItems({ status: 'previewed' })
            .find((i) => i.batchId)?.batchId;
          const batchId = asString(req?.batchId) ?? firstPreviewedBatch ?? 'batch-default';
          const scopeSummary = asString(req?.scopeSummary) ?? '批量确认所有已独立核实的受控出口项';
          const grantGeneration = asNumber(req?.grantGeneration) ?? this.getGrantGenerationFn?.();
          const result = this.deliveryManager.approveBatchSelectedAll(batchId, {
            scopeSummary,
            ...(grantGeneration !== undefined ? { grantGeneration } : {}),
          });
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, result, state };
        }

        case 'm3_dispatch_item': {
          const itemId = asString(req?.itemId);
          const batchId = asString(req?.batchId);
          const currentGrantGeneration =
            asNumber(req?.currentGrantGeneration) ?? this.getGrantGenerationFn?.();
          if (itemId) {
            const result = await this.deliveryManager.dispatchItem(itemId, {
              ...(asString(req?.actionId) ? { actionId: asString(req?.actionId) } : {}),
              ...(currentGrantGeneration !== undefined ? { currentGrantGeneration } : {}),
            });
            const deliveryAnchorNode = this.recordDeliveryAnchorIfVerified(result.item);
            const state = this.getState();
            this.emitStateChanged();
            return {
              ok: true,
              result,
              ...(deliveryAnchorNode ? { deliveryAnchorNode } : {}),
              state,
            };
          }
          if (batchId) {
            const result = await this.deliveryManager.dispatchApprovedInBatch(batchId, {
              ...(currentGrantGeneration !== undefined ? { currentGrantGeneration } : {}),
            });
            const anchorNodes: unknown[] = [];
            for (const dispatched of result.dispatched) {
              const anchor = this.recordDeliveryAnchorIfVerified(dispatched.item);
              if (anchor) anchorNodes.push(anchor);
            }
            const state = this.getState();
            this.emitStateChanged();
            return {
              ok: true,
              result,
              ...(anchorNodes.length > 0 ? { deliveryAnchorNodes: anchorNodes } : {}),
              state,
            };
          }
          return { ok: false, code: 'INVALID_INPUT', error: 'itemId or batchId is required' };
        }

        case 'm3_verify_item': {
          const itemId = asString(req?.itemId);
          if (!itemId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'itemId is required' };
          }
          const result = await this.deliveryManager.verifyDeliveryItem(itemId);
          const verifiedItem = this.deliveryManager.listItems().find((i) => i.itemId === itemId);
          const deliveryAnchorNode = this.recordDeliveryAnchorIfVerified(verifiedItem);
          const state = this.getState();
          this.emitStateChanged();
          return {
            ok: true,
            result,
            ...(deliveryAnchorNode ? { deliveryAnchorNode } : {}),
            state,
          };
        }

        case 'm3_poll_replies': {
          if (!this.smtpAddress) {
            return {
              ok: false,
              code: 'SMTP_NOT_RUNNING',
              error: '127.0.0.1 测试邮件服务未启动，无法拉取桌外回信',
            };
          }
          const replies = await fetchLoopbackSmtpReplies(this.smtpAddress.httpBaseUrl, {
            ...(asString(req?.to) ? { to: asString(req?.to) } : {}),
            ...(asString(req?.from) ? { from: asString(req?.from) } : {}),
            ...(asString(req?.inReplyTo) ? { inReplyTo: asString(req?.inReplyTo) } : {}),
          });
          const currentPageToObjectMap =
            req?.currentPageToObjectMap && typeof req.currentPageToObjectMap === 'object'
              ? (req.currentPageToObjectMap as Record<string, SpreadsheetIdentityKey>)
              : undefined;
          const newCandidates: IncomingReplyCandidate[] = [];
          for (const reply of replies) {
            const replyKey = reply.replyMessageId ?? reply.messageId;
            if (replyKey && this.ingestedReplyIds.has(replyKey)) continue;
            const candidate = this.deliveryManager.ingestIncomingReply({
              ...reply,
              ...(currentPageToObjectMap ? { currentPageToObjectMap } : {}),
            });
            if (replyKey) this.ingestedReplyIds.add(replyKey);
            newCandidates.push(candidate);
          }
          const state = this.getState();
          this.emitStateChanged();
          return {
            ok: true,
            polledCount: replies.length,
            newCandidates,
            replyCandidates: state.replyCandidates,
            state,
          };
        }

        case 'm3_inject_test_reply': {
          const from = asString(req?.from);
          const toRaw = req?.to;
          const to = Array.isArray(toRaw)
            ? toRaw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : asString(toRaw) ?? 'coordinator@batonpass.example.test';
          const subject = asString(req?.subject) ?? 'Re: 拜访确认';
          const bodyText = typeof req?.bodyText === 'string' ? req.bodyText : '';
          if (!from || !bodyText.trim()) {
            return {
              ok: false,
              code: 'INVALID_INPUT',
              error: 'from and bodyText are required for m3_inject_test_reply',
            };
          }
          const inReplyTo = asString(req?.inReplyTo);
          const references = asStringArray(req?.references);
          const messageId = asString(req?.messageId);
          const currentPageToObjectMap =
            req?.currentPageToObjectMap && typeof req.currentPageToObjectMap === 'object'
              ? (req.currentPageToObjectMap as Record<string, SpreadsheetIdentityKey>)
              : undefined;

          const storedReply = this.smtpServer
            ? this.smtpServer.injectReply({
                from,
                to,
                subject,
                bodyText,
                ...(inReplyTo ? { inReplyTo } : {}),
                ...(references ? { references } : {}),
                ...(messageId ? { messageId } : {}),
              })
            : null;

          let candidate: IncomingReplyCandidate | null = null;
          if (req?.autoIngest !== false) {
            const replyInput: IncomingReplyInput = {
              replyMessageId: storedReply?.messageId ?? messageId,
              from,
              to,
              subject,
              bodyText,
              ...(inReplyTo ? { inReplyTo } : {}),
              ...(references ? { references } : {}),
              ...(asNumber(req?.referencedPage) !== undefined
                ? { referencedPage: asNumber(req?.referencedPage) }
                : {}),
              ...(typeof req?.isForwarded === 'boolean' ? { isForwarded: req.isForwarded } : {}),
              ...(currentPageToObjectMap ? { currentPageToObjectMap } : {}),
            };
            candidate = this.deliveryManager.ingestIncomingReply(replyInput);
            if (candidate.replyMessageId) {
              this.ingestedReplyIds.add(candidate.replyMessageId);
            }
          }
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, storedReply, candidate, state };
        }

        case 'm3_resolve_reply': {
          const candidateId = asString(req?.candidateId);
          const visitId = asString(req?.visitId) ?? asString(req?.matchedVisitId);
          const companyId = asString(req?.companyId) ?? asString(req?.matchedCompanyId);
          let deliveryItemId =
            asString(req?.deliveryItemId) ?? asString(req?.matchedDeliveryItemId);
          if (!deliveryItemId && companyId) {
            const matchingSent = this.deliveryManager
              .listItems({ channel: 'test_smtp_host_adapter', companyId })
              .filter((i) => i.status === 'submitted' || i.status === 'verified' || i.status === 'unknown');
            if (matchingSent.length === 1) {
              deliveryItemId = matchingSent[0]!.itemId;
            }
          }
          if (!candidateId || !deliveryItemId || !visitId || !companyId) {
            return {
              ok: false,
              code: 'INVALID_INPUT',
              error: 'candidateId, deliveryItemId (or matchedDeliveryItemId), visitId, and companyId are required',
            };
          }
          const originalPage =
            asNumber(req?.originalPage) ?? asNumber(req?.matchedOriginalPage);
          const candidate = this.deliveryManager.resolveAmbiguousReplyCandidate(candidateId, {
            deliveryItemId,
            visitId,
            companyId,
            ...(originalPage !== undefined ? { originalPage } : {}),
            ...(asString(req?.note) ? { note: asString(req?.note) } : {}),
          });
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, candidate, state };
        }

        case 'm3_approve_reply_candidate': {
          const candidateId = asString(req?.candidateId);
          if (!candidateId) {
            return { ok: false, code: 'INVALID_INPUT', error: 'candidateId is required' };
          }
          const candidate = this.deliveryManager.approveReplyCandidate(candidateId);
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, candidate, state };
        }

        // ---------------- Trial Workspace Materialize / Reset ----------------

        case 'trial_materialize_set': {
          const rawSetId = asString(req?.setId) ?? 'set-a';
          if (!isValidTrialSetId(rawSetId)) {
            return {
              ok: false,
              code: 'INVALID_INPUT',
              error: `Unsupported trial setId "${rawSetId}" (expected set-a | set-b | set-c)`,
            };
          }
          const explicitTargetDir = asString(req?.targetDir);
          const resolvedDefault = explicitTargetDir
            ? { targetDir: explicitTargetDir }
            : this.resolveDefaultTrialDir(rawSetId, req?.usePrivateDir === true);
          const workspace: MaterializedTrialWorkspace = materializeTrialWorkspace(
            resolvedDefault.targetDir,
            rawSetId,
            writeTemplateWorkbook,
          );
          this.trialWorkspace = {
            activeSetId: workspace.setId,
            workspaceDir: workspace.targetDir,
            manifestPath: workspace.manifestPath,
            answerKeyPath: workspace.answerKeyPath,
            files: workspace.manifest.files.map((f) => f.relativePath),
            ...(resolvedDefault.sharedMountName
              ? { sharedMountName: resolvedDefault.sharedMountName }
              : {}),
            ...(resolvedDefault.relativeSubdir
              ? { relativeSubdir: resolvedDefault.relativeSubdir }
              : {}),
          };
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, workspace, trialWorkspace: this.trialWorkspace, state };
        }

        case 'trial_reset_set': {
          const rawSetId = asString(req?.setId) ?? this.trialWorkspace?.activeSetId ?? 'set-a';
          if (!isValidTrialSetId(rawSetId)) {
            return {
              ok: false,
              code: 'INVALID_INPUT',
              error: `Unsupported trial setId "${rawSetId}" (expected set-a | set-b | set-c)`,
            };
          }
          const explicitTargetDir = asString(req?.targetDir);
          const resolvedDefault = explicitTargetDir
            ? { targetDir: explicitTargetDir }
            : this.trialWorkspace?.activeSetId === rawSetId && this.trialWorkspace.workspaceDir
              ? {
                  targetDir: this.trialWorkspace.workspaceDir,
                  ...(this.trialWorkspace.sharedMountName
                    ? { sharedMountName: this.trialWorkspace.sharedMountName }
                    : {}),
                  ...(this.trialWorkspace.relativeSubdir
                    ? { relativeSubdir: this.trialWorkspace.relativeSubdir }
                    : {}),
                }
              : this.resolveDefaultTrialDir(rawSetId, req?.usePrivateDir === true);
          const workspace: MaterializedTrialWorkspace = resetTrialWorkspace(
            resolvedDefault.targetDir,
            rawSetId,
            writeTemplateWorkbook,
          );
          this.trialWorkspace = {
            activeSetId: workspace.setId,
            workspaceDir: workspace.targetDir,
            manifestPath: workspace.manifestPath,
            answerKeyPath: workspace.answerKeyPath,
            files: workspace.manifest.files.map((f) => f.relativePath),
            ...(resolvedDefault.sharedMountName
              ? { sharedMountName: resolvedDefault.sharedMountName }
              : {}),
            ...(resolvedDefault.relativeSubdir
              ? { relativeSubdir: resolvedDefault.relativeSubdir }
              : {}),
          };
          const state = this.getState();
          this.emitStateChanged();
          return { ok: true, workspace, trialWorkspace: this.trialWorkspace, state };
        }

        default:
          return {
            ok: false,
            code: 'UNKNOWN_ACTION',
            error: `Unsupported collab desk action: "${action}"`,
          };
      }
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'COLLAB_ERROR';
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        code,
        error: message,
        state: this.getState(),
      };
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stopTestServices();
  }
}
