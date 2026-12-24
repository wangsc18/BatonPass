/**
 * Stage 8A (#406): Host-Side Tree Steward Service (`StewardHostService` + `ElectronSafeStorageSecretStore`).
 *
 * Pure Node/TypeScript module (ZERO top-level Electron imports so headless `tsx` tests run cleanly;
 * Electron's `safeStorage` is injected by `VmManager` at runtime).
 *
 * Security & Reliability Invariants:
 * - `ElectronSafeStorageSecretStore` encrypts API keys via OS Keychain / Electron `safeStorage`
 *   and atomically persists ciphertext at `0o600` (`O_CREAT | O_EXCL | O_NOFOLLOW` inside `0o700` dir).
 *   When encryption is unavailable, `setSecret` FAILS CLOSED (NEVER writes plaintext API keys to disk!).
 * - Zero `hostPath` leakage in `getPublicSnapshot()`, `analyzeMergeImpact()`, `buildOutboundManifest()`,
 *   or `runChannelAFusion()`.
 * - Mid-flight human revisions (`applyHumanRevision`) immediately invalidate any prior `approvalToken`
 *   and recompute `DecisionImpactMap` + `RevisionDeltaBrief` (Codex §4).
 * - Channel A fusion runs ONLY inside the isolated Layer 3 `outputDir`, enforces per-file outbound
 *   manifest + explicit external consent, and ALWAYS freezes an immutable candidate via
 *   `multiNodeMerge.submitAgentMergeOutput` + `verifyAgentMergeOutput` (model NEVER self-commits!).
 * - Active Channel A runs are immediately aborted on user cancel, grant revoke/RO downgrade,
 *   human takeover, or shutdown.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentMergeStagingSlotPublicView,
  AgentSessionIdentity,
  DecisionImpactMap,
  FloorSnapshot,
  HumanConstraintRevision,
  MultiNodeMergePlan,
  SharedFolderGrant,
  StewardChannelAOutboundManifest,
  StewardChannelARunPublicView,
  StewardPolicyConfig,
  StewardPublicSnapshot,
  StewardTaskScopeAuthorization,
  VmLifecycleState,
} from '@batonpass/protocol';
import {
  assertNoSymlinkInsideOutputDir,
  buildChannelAOutboundManifest,
  buildSimulatedMergedWorkspace,
  DecisionImpactAnalyzer,
  DEFAULT_USER_STATE_DIR,
  ensurePrivateUserDir,
  ExplorationSlotManager,
  HumanDecisionStore,
  MultiNodeMergeOrchestrator,
  runChannelASemanticFusion,
  sanitizeMultiNodeMergePlanForPublic,
  TreeStewardError,
  TreeStewardKernel,
  type AuthorizeTaskScopeInput,
  type ChannelACandidateFileInput,
  type ChannelAFusionResult,
  type ExplorationApprovalDecision,
  type ModelAuditHintInput,
  type RevisionDeltaBrief,
  type StewardSecretStorePort,
  type UpdateStewardPolicyInput,
} from '@batonpass/core';

export const DEFAULT_STEWARD_SECRETS_PATH = path.join(DEFAULT_USER_STATE_DIR, 'steward-secrets.enc');
const MAX_SECRETS_FILE_BYTES = 256 * 1024;
const MAX_SCAN_FILE_BYTES = 256 * 1024;

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface PersistedEncryptedSecretsFile {
  version: 1;
  /** Secret key name -> base64-encoded OS-encrypted buffer (NEVER plaintext). */
  secrets: Record<string, string>;
}

function assertNotLibraryCaches(filePath: string): string {
  const resolved = path.resolve(filePath);
  const homeCaches = path
    .resolve(os.homedir(), 'Library', 'Caches')
    .replace(/\\/g, '/')
    .toLowerCase();
  const normalized = resolved.replace(/\\/g, '/').toLowerCase();
  if (
    normalized === homeCaches ||
    normalized.startsWith(`${homeCaches}/`) ||
    /(^|\/)library\/caches(\/|$)/i.test(normalized)
  ) {
    throw new TreeStewardError(
      'INVALID_STORE',
      `Refusing Steward secret storage inside Library/Caches: "${resolved}"`,
    );
  }
  return resolved;
}

function writeAtomicJson0600(filePath: string, data: unknown): void {
  const resolved = assertNotLibraryCaches(filePath);
  const dir = ensurePrivateUserDir(path.dirname(resolved));
  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
  if (payload.length > MAX_SECRETS_FILE_BYTES) {
    throw new TreeStewardError('INVALID_STORE', 'Refusing oversized encrypted secret store');
  }
  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new TreeStewardError('INVALID_STORE', 'Refusing non-regular secret store target');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let fd: number | null = null;
  try {
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.fchmodSync(fd, 0o600);
    let offset = 0;
    while (offset < payload.length) {
      const n = fs.writeSync(fd, payload, offset, payload.length - offset);
      if (n <= 0) throw new Error('Short write persisting encrypted secrets');
      offset += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function readEncryptedSecretsFileStrict(filePath: string): PersistedEncryptedSecretsFile {
  const resolved = assertNotLibraryCaches(filePath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { version: 1, secrets: {} };
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new TreeStewardError('INVALID_STORE', 'Refusing symlink or non-file secret store');
  }
  if (st.size > MAX_SECRETS_FILE_BYTES) {
    throw new TreeStewardError('INVALID_STORE', 'Encrypted secret store exceeds size limit');
  }
  const modeBits = st.mode & 0o777;
  if ((modeBits & 0o077) !== 0) {
    throw new TreeStewardError(
      'INVALID_STORE',
      `Refusing over-permissive secret store permissions (0${modeBits.toString(8)})`,
    );
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TreeStewardError('INVALID_STORE', 'Corrupted encrypted secret store JSON');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed as PersistedEncryptedSecretsFile).version !== 1 ||
    typeof (parsed as PersistedEncryptedSecretsFile).secrets !== 'object' ||
    (parsed as PersistedEncryptedSecretsFile).secrets === null ||
    Array.isArray((parsed as PersistedEncryptedSecretsFile).secrets)
  ) {
    throw new TreeStewardError('INVALID_STORE', 'Malformed encrypted secret store schema');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries((parsed as PersistedEncryptedSecretsFile).secrets)) {
    if (typeof k === 'string' && typeof v === 'string' && v.length > 0) {
      out[k] = v;
    }
  }
  return { version: 1, secrets: out };
}

/**
 * OS-encrypted host secret store backed by Electron `safeStorage` + atomic `0o600` file.
 * Strictly fails closed when OS encryption is unavailable — NEVER writes plaintext secrets to disk.
 */
export class ElectronSafeStorageSecretStore implements StewardSecretStorePort {
  private readonly filePath: string;
  private readonly safeStorage?: SafeStorageAdapter;

  constructor(opts?: { filePath?: string; safeStorage?: SafeStorageAdapter }) {
    this.filePath = assertNotLibraryCaches(opts?.filePath ?? DEFAULT_STEWARD_SECRETS_PATH);
    this.safeStorage = opts?.safeStorage;
  }

  private requireEncryptionAvailable(): SafeStorageAdapter {
    if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
      throw new TreeStewardError(
        'SECRET_STORE_UNAVAILABLE',
        '系统安全加密存储（Electron safeStorage / Keychain）当前不可用，拒绝明文落盘 API Key',
      );
    }
    return this.safeStorage;
  }

  hasSecret(keyName: string): boolean {
    if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
      return false;
    }
    try {
      const store = readEncryptedSecretsFileStrict(this.filePath);
      return typeof store.secrets[keyName] === 'string' && store.secrets[keyName]!.length > 0;
    } catch {
      return false;
    }
  }

  getSecret(keyName: string): string | null {
    const ss = this.requireEncryptionAvailable();
    const store = readEncryptedSecretsFileStrict(this.filePath);
    const b64 = store.secrets[keyName];
    if (!b64) return null;
    try {
      const buf = Buffer.from(b64, 'base64');
      const plain = ss.decryptString(buf);
      return plain.trim() ? plain : null;
    } catch {
      throw new TreeStewardError(
        'SECRET_STORE_UNAVAILABLE',
        '无法解密已保存的 API Key（系统密钥链签名或权限可能已变化），请重新输入保存',
      );
    }
  }

  setSecret(keyName: string, secretValue: string): void {
    const ss = this.requireEncryptionAvailable();
    const clean = secretValue.trim();
    if (!clean) {
      throw new TreeStewardError('INVALID_POLICY', 'API Key must be non-empty');
    }
    const encrypted = ss.encryptString(clean);
    const store = readEncryptedSecretsFileStrict(this.filePath);
    store.secrets[keyName] = encrypted.toString('base64');
    writeAtomicJson0600(this.filePath, store);
  }

  deleteSecret(keyName: string): void {
    let store: PersistedEncryptedSecretsFile;
    try {
      store = readEncryptedSecretsFileStrict(this.filePath);
    } catch {
      return;
    }
    if (!(keyName in store.secrets)) return;
    delete store.secrets[keyName];
    writeAtomicJson0600(this.filePath, store);
  }
}

export interface StewardHostServiceOptions {
  /** Persistent private state root (`~/.batonpass`, NEVER `Library/Caches`). */
  stateDir?: string;
  /** Optional explicit secret store (takes priority over `safeStorage`). */
  secretStore?: StewardSecretStorePort;
  /** Optional Electron `safeStorage` adapter used to back `ElectronSafeStorageSecretStore`. */
  safeStorage?: SafeStorageAdapter;
  multiNodeMerge: MultiNodeMergeOrchestrator;
  explorationSlots: ExplorationSlotManager;
  humanDecisionStore: HumanDecisionStore;
  resolveGrant: (grantId: string) => SharedFolderGrant | null | undefined;
  getGrantGeneration: () => number;
  getVmState: () => VmLifecycleState;
  getFloorSnapshot: () => FloorSnapshot;
  isRecoveryRequired: () => boolean;
  syncFoldersToRunningVm?: () => Promise<void>;
  waitForGuestMountVisible?: (mountName: string) => Promise<boolean>;
  legacyExplorationEnabled?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onStateChanged?: () => void;
}

export interface EvaluateAgentExploreInput {
  taskId?: string;
  grantId: string;
  baseNodeId: string;
  premise: string;
  harness?: string;
  scopeId?: string;
}

export interface ApplyHumanRevisionInput {
  mergeId: string;
  constraintText: string;
  targetImpactId?: string;
  targetRelativePath?: string;
  targetReplacementText?: string;
}

export interface RunChannelAFusionInput {
  mergeId: string;
  userExcludedPaths?: string[];
  externalConsentConfirmed?: boolean;
}

function readRegularFileSafe(rootDir: string, relativePath: string): Buffer | null {
  try {
    const resolvedRoot = fs.realpathSync(rootDir);
    const fullPath = path.resolve(resolvedRoot, relativePath);
    const rel = path.relative(resolvedRoot, fullPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
    return fs.readFileSync(fullPath);
  } catch {
    return null;
  }
}

function measureDirectoryBudgetQuick(
  rootDir: string,
  maxBytes: number,
  maxFiles: number,
): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || bytes > maxBytes || files > maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (bytes > maxBytes || files > maxFiles) return;
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '.DS_Store') continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        files += 1;
        try {
          bytes += fs.lstatSync(full).size;
        } catch {}
      }
    }
  };
  walk(rootDir, 0);
  return { bytes, files };
}

export class StewardHostService {
  readonly kernel: TreeStewardKernel;
  readonly impactAnalyzer: DecisionImpactAnalyzer;

  private readonly multiNodeMerge: MultiNodeMergeOrchestrator;
  private readonly explorationSlots: ExplorationSlotManager;
  private readonly humanDecisionStore: HumanDecisionStore;
  private readonly resolveGrant: (grantId: string) => SharedFolderGrant | null | undefined;
  private readonly getGrantGeneration: () => number;
  private readonly getVmState: () => VmLifecycleState;
  private readonly getFloorSnapshot: () => FloorSnapshot;
  private readonly isRecoveryRequired: () => boolean;
  private readonly syncFoldersToRunningVm?: () => Promise<void>;
  private readonly waitForGuestMountVisible?: (mountName: string) => Promise<boolean>;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private readonly onStateChanged?: () => void;

  private readonly activeAbortControllers = new Map<
    string,
    { controller: AbortController; mergeId: string; grantId: string }
  >();
  private readonly revisionsByMergeId = new Map<string, HumanConstraintRevision[]>();
  private readonly impactMapByMergeId = new Map<string, DecisionImpactMap>();
  private readonly deltaBriefByMergeId = new Map<string, RevisionDeltaBrief>();
  private activeImpactMergeId: string | null = null;

  constructor(opts: StewardHostServiceOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.multiNodeMerge = opts.multiNodeMerge;
    this.explorationSlots = opts.explorationSlots;
    this.humanDecisionStore = opts.humanDecisionStore;
    this.resolveGrant = opts.resolveGrant;
    this.getGrantGeneration = opts.getGrantGeneration;
    this.getVmState = opts.getVmState;
    this.getFloorSnapshot = opts.getFloorSnapshot;
    this.isRecoveryRequired = opts.isRecoveryRequired;
    this.syncFoldersToRunningVm = opts.syncFoldersToRunningVm;
    this.waitForGuestMountVisible = opts.waitForGuestMountVisible;
    this.fetchImpl = opts.fetchImpl;
    this.onStateChanged = opts.onStateChanged;

    const stateDir = opts.stateDir ?? DEFAULT_USER_STATE_DIR;
    const secretStore: StewardSecretStorePort =
      opts.secretStore ??
      new ElectronSafeStorageSecretStore({
        filePath: path.join(stateDir, 'steward-secrets.enc'),
        safeStorage: opts.safeStorage,
      });

    this.kernel = new TreeStewardKernel({
      stateDir,
      secretStore,
      ...(opts.legacyExplorationEnabled !== undefined
        ? { legacyExplorationEnabled: opts.legacyExplorationEnabled }
        : {}),
      resolveGrantGeneration: (grantId) => {
        const g = this.resolveGrant(grantId);
        if (!g || !g.enabled || g.mode !== 'rw') return null;
        return this.getGrantGeneration();
      },
      now: this.now,
    });
    this.impactAnalyzer = new DecisionImpactAnalyzer({ now: this.now });
  }

  private emitChanged(): void {
    try {
      this.onStateChanged?.();
    } catch {}
  }

  getPublicSnapshot(activeMergeId?: string | null): StewardPublicSnapshot {
    const mergeId =
      activeMergeId !== undefined
        ? activeMergeId
        : (this.activeImpactMergeId ?? this.kernel.getActiveRun()?.mergeId ?? null);
    return this.kernel.getPublicSnapshot({
      activeImpactMap: mergeId ? (this.impactMapByMergeId.get(mergeId) ?? null) : null,
      activeRevisions: mergeId ? (this.revisionsByMergeId.get(mergeId) ?? []) : [],
    });
  }

  getLatestDeltaBrief(mergeId: string): RevisionDeltaBrief | null {
    return this.deltaBriefByMergeId.get(mergeId) ?? null;
  }

  updatePolicy(patch: UpdateStewardPolicyInput): StewardPolicyConfig {
    const updated = this.kernel.updatePolicy(patch);
    this.emitChanged();
    return updated;
  }

  async setApiKey(apiKey: string): Promise<{ policy: StewardPolicyConfig; hasApiKey: boolean }> {
    await this.kernel.setLlmApiKey(apiKey);
    const hasApiKey = await this.kernel.hasLlmApiKey();
    this.emitChanged();
    return { policy: this.kernel.getPolicy(), hasApiKey };
  }

  async deleteApiKey(): Promise<{ policy: StewardPolicyConfig; hasApiKey: boolean }> {
    await this.kernel.deleteLlmApiKey();
    const hasApiKey = await this.kernel.hasLlmApiKey();
    this.emitChanged();
    return { policy: this.kernel.getPolicy(), hasApiKey };
  }

  authorizeTaskScope(
    input: Omit<AuthorizeTaskScopeInput, 'grantGeneration'> & { grantGeneration?: number },
  ): StewardTaskScopeAuthorization {
    const scope = this.kernel.authorizeTaskScope({
      ...input,
      grantGeneration: input.grantGeneration ?? this.getGrantGeneration(),
    });
    this.emitChanged();
    return scope;
  }

  revokeTaskScope(scopeId: string, reason = 'manual_revoke'): StewardTaskScopeAuthorization | null {
    const revoked = this.kernel.revokeTaskScope(scopeId, reason);
    this.emitChanged();
    return revoked;
  }

  /**
   * Evaluates a Guest Agent exploration request through Layer S0 (`TreeStewardKernel`):
   * - Respects `auto_isolated`, `ask_human` (matching active task scope), and `off`.
   * - Enforces `canAgentAct`, `recoveryRequired`, grant validity/mode, rate cap, and directory size cap.
   */
  evaluateAgentExploreRequest(input: EvaluateAgentExploreInput): ExplorationApprovalDecision {
    const grant = this.resolveGrant(input.grantId);
    const floor = this.getFloorSnapshot();
    const vmState = this.getVmState();
    const policy = this.kernel.getPolicy();
    const slotPolicy = this.explorationSlots.getPolicy();
    const activeSlots = this.explorationSlots.listSlots({ includeInactive: false });
    const activeSlotCount = activeSlots.filter(
      (s) => s.status === 'active' || s.status === 'sealed',
    ).length;

    const effectiveTaskId =
      input.taskId?.trim() || `task_${input.grantId}_${input.baseNodeId.slice(0, 24)}`;
    const taskSlots = this.explorationSlots.listSlots({
      taskId: effectiveTaskId,
      includeInactive: true,
    });
    const taskActiveSlotCount = taskSlots.filter(
      (s) => s.status === 'active' || s.status === 'sealed',
    ).length;

    let sourceBytes: number | undefined;
    let sourceFileCount: number | undefined;
    if (grant && grant.enabled) {
      const measured = measureDirectoryBudgetQuick(
        grant.hostPath,
        policy.maxAutoCloneBytes + 1,
        policy.maxAutoCloneFiles + 1,
      );
      sourceBytes = measured.bytes;
      sourceFileCount = measured.files;
    }

    const decision = this.kernel.evaluateExplorationApproval({
      taskId: effectiveTaskId,
      grantId: input.grantId,
      grantEnabled: Boolean(grant?.enabled),
      grantMode: grant?.mode ?? 'ro',
      grantGeneration: this.getGrantGeneration(),
      baseNodeId: input.baseNodeId,
      premise: input.premise,
      ...(input.harness ? { harness: input.harness } : {}),
      initiatedBy: 'agent',
      recoveryRequired: this.isRecoveryRequired(),
      canAgentAct: floor.canAgentAct,
      floorState: floor.state,
      vmState,
      activeSlotCount,
      maxConcurrentSlots: slotPolicy.maxConcurrentSlots,
      taskBranchCount: taskSlots.length,
      maxBranchesPerTask: slotPolicy.maxBranchesPerTask,
      taskActiveSlotCount,
      ...(sourceBytes !== undefined ? { sourceBytes } : {}),
      ...(sourceFileCount !== undefined ? { sourceFileCount } : {}),
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
    });
    this.emitChanged();
    return decision;
  }

  private resolveLiveTargetDirForPlan(plan: MultiNodeMergePlan): string {
    const grant = this.resolveGrant(plan.targetGrantId);
    if (!grant || !grant.hostPath) {
      throw new TreeStewardError(
        'INVALID_POLICY',
        `无法解析合并方案 "${plan.mergeId}" 的目标目录授权 "${plan.targetGrantId}"`,
      );
    }
    return grant.hostPath;
  }

  private collectStagedWorkspaceOverlay(plan: MultiNodeMergePlan): {
    stagedFilesByRelPath: Record<string, Buffer>;
    deletedRelPaths: string[];
  } {
    const stagedFilesByRelPath: Record<string, Buffer> = {};
    const deletedRelPaths: string[] = [];
    const slotPaths = this.multiNodeMerge.getAgentMergeSlotHostPaths(plan.mergeId);
    const stagingDir = plan.privateStagingDir;

    for (const fp of plan.filePlans) {
      if (!fp.selected || fp.action === 'skip_unchanged') continue;
      let buf: Buffer | null = null;
      if (fp.layer === 'agent_semantic_slot' && slotPaths?.outputDir) {
        buf = readRegularFileSafe(slotPaths.outputDir, fp.relativePath);
      }
      if (!buf && stagingDir) {
        buf = readRegularFileSafe(path.join(stagingDir, 'staged'), fp.relativePath);
      }
      if (!buf && stagingDir && fp.chosenAlias) {
        buf = readRegularFileSafe(
          path.join(stagingDir, 'snapshots', fp.chosenAlias),
          fp.relativePath,
        );
      }
      if (!buf && stagingDir && fp.action === 'keep_base') {
        buf = readRegularFileSafe(path.join(stagingDir, 'snapshots', 'base'), fp.relativePath);
      }
      if (buf) {
        stagedFilesByRelPath[fp.relativePath] = buf;
      }
    }

    // Also overlay any extra regular files written into an open Layer 3 outputDir (e.g. cross-file repair)
    if (slotPaths?.outputDir) {
      const walkOutput = (dir: string, relPrefix: string, depth: number) => {
        if (depth > 6) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (ent.name === '.git' || ent.name === '.DS_Store' || ent.isSymbolicLink()) continue;
          const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walkOutput(full, rel, depth + 1);
          } else if (ent.isFile() && !(rel in stagedFilesByRelPath)) {
            const buf = readRegularFileSafe(slotPaths.outputDir, rel);
            if (buf) stagedFilesByRelPath[rel] = buf;
          }
        }
      };
      walkOutput(slotPaths.outputDir, '', 0);
    }

    return { stagedFilesByRelPath, deletedRelPaths };
  }

  /**
   * Builds a strictly read-only simulated post-publish workspace and runs deterministic
   * `DecisionImpactAnalyzer` (works 100% offline with ZERO API key!).
   */
  analyzeMergeImpact(
    mergeId: string,
    opts?: {
      modelAuditHints?: ModelAuditHintInput[];
      semanticAuditExecuted?: boolean;
    },
  ): {
    impactMap: DecisionImpactMap;
    revisions: HumanConstraintRevision[];
    deltaBrief: RevisionDeltaBrief | null;
  } {
    const plan = this.multiNodeMerge.getPlan(mergeId, { includeInternalPaths: true });
    if (!plan) {
      throw new TreeStewardError('INVALID_POLICY', `未找到合并方案 "${mergeId}"`);
    }
    const liveTargetDir = this.resolveLiveTargetDirForPlan(plan);
    const { stagedFilesByRelPath, deletedRelPaths } = this.collectStagedWorkspaceOverlay(plan);

    const workspace = buildSimulatedMergedWorkspace({
      liveTargetDir,
      stagedFilesByRelPath,
      deletedRelPaths,
    });
    const activeDecisions = this.humanDecisionStore.getActiveForBranch(plan.targetBranchId, {
      ...(plan.taskId ? { taskId: plan.taskId } : {}),
      verifiedOnly: true,
      includePermanent: true,
      now: this.now(),
      limit: 32,
    });
    const revisions = this.revisionsByMergeId.get(mergeId) ?? [];
    const impactMap = this.impactAnalyzer.analyze({
      mergeId,
      planRevision: plan.planRevision ?? 1,
      workspace,
      mergeInstruction: plan.instruction,
      activeDecisions,
      revisions,
      ...(opts?.modelAuditHints ? { modelAuditHints: opts.modelAuditHints } : {}),
      ...(opts?.semanticAuditExecuted !== undefined
        ? { semanticAuditExecuted: opts.semanticAuditExecuted }
        : {}),
    });

    this.impactMapByMergeId.set(mergeId, impactMap);
    this.activeImpactMergeId = mergeId;

    let deltaBrief: RevisionDeltaBrief | null = null;
    if (revisions.length > 0) {
      deltaBrief = this.impactAnalyzer.buildRevisionDeltaBrief(revisions, impactMap);
      this.deltaBriefByMergeId.set(mergeId, deltaBrief);
    }

    this.kernel.recordAuditEntry({
      action: 'impact_analysis',
      outcome: 'completed',
      mergeId,
      ...(plan.taskId ? { taskId: plan.taskId } : {}),
      summary: `波及分析完成：已对齐 ${impactMap.summary.aligned}、待重看 ${impactMap.summary.needsReview}、矛盾 ${impactMap.summary.contradiction}、原样保留 ${impactMap.summary.preservedUnaffected}`,
    });
    this.emitChanged();
    return { impactMap, revisions: revisions.map((r) => ({ ...r })), deltaBrief };
  }

  /**
   * Records a mid-flight human constraint revision or inline sentence edit (Codex §4):
   * - Optionally applies exact replacement ONLY inside the isolated Layer 3 `outputDir` (NEVER live target!),
   * - Immediately invalidates any prior `approvalToken` so stale reviewed versions cannot commit,
   * - Recomputes `DecisionImpactMap` and `RevisionDeltaBrief` for immediate UI & Harness feedback.
   */
  applyHumanRevision(input: ApplyHumanRevisionInput): {
    revision: HumanConstraintRevision;
    revisions: HumanConstraintRevision[];
    impactMap: DecisionImpactMap;
    deltaBrief: RevisionDeltaBrief;
    plan: Omit<MultiNodeMergePlan, 'privateStagingDir'>;
    appliedInlineToOutput: boolean;
  } {
    const plan = this.multiNodeMerge.getPlan(input.mergeId, { includeInternalPaths: true });
    if (!plan) {
      throw new TreeStewardError('INVALID_POLICY', `未找到合并方案 "${input.mergeId}"`);
    }

    const prevRevisions = this.revisionsByMergeId.get(input.mergeId) ?? [];
    const prevImpactMap = this.impactMapByMergeId.get(input.mergeId);
    const revisions = this.impactAnalyzer.applyInlineRevision(prevRevisions, {
      mergeId: input.mergeId,
      constraintText: input.constraintText,
      ...(input.targetImpactId ? { targetImpactId: input.targetImpactId } : {}),
      ...(input.targetRelativePath ? { targetRelativePath: input.targetRelativePath } : {}),
      ...(input.targetReplacementText
        ? { targetReplacementText: input.targetReplacementText }
        : {}),
    });
    const revision = revisions[revisions.length - 1]!;
    this.revisionsByMergeId.set(input.mergeId, revisions);

    // If user edited a specific line inline AND an isolated Layer 3 outputDir is open, apply safely inside outputDir ONLY
    let appliedInlineToOutput = false;
    const slotPaths = this.multiNodeMerge.getAgentMergeSlotHostPaths(input.mergeId);
    if (
      slotPaths?.outputDir &&
      input.targetRelativePath &&
      typeof input.targetReplacementText === 'string' &&
      input.targetReplacementText.trim().length > 0
    ) {
      try {
        const targetOutFile = assertNoSymlinkInsideOutputDir(
          slotPaths.outputDir,
          input.targetRelativePath,
        );
        const st = fs.lstatSync(targetOutFile);
        if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_SCAN_FILE_BYTES) {
          const originalText = fs.readFileSync(targetOutFile, 'utf8');
          const matchedImpact = input.targetImpactId
            ? prevImpactMap?.items.find((i) => i.impactId === input.targetImpactId)
            : undefined;
          let updatedText: string | null = null;
          if (matchedImpact?.excerpt && originalText.includes(matchedImpact.excerpt)) {
            updatedText = originalText.replace(
              matchedImpact.excerpt,
              input.targetReplacementText.trim(),
            );
          } else if (
            typeof matchedImpact?.lineNumber === 'number' &&
            matchedImpact.lineNumber >= 1
          ) {
            const lines = originalText.split(/\r?\n/);
            const idx = matchedImpact.lineNumber - 1;
            if (idx >= 0 && idx < lines.length) {
              lines[idx] = input.targetReplacementText.trim();
              updatedText = lines.join('\n');
            }
          }
          if (updatedText !== null && updatedText !== originalText) {
            const tmpPath = `${targetOutFile}.rev.${crypto.randomBytes(4).toString('hex')}.tmp`;
            fs.writeFileSync(tmpPath, updatedText, { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(tmpPath, targetOutFile);
            appliedInlineToOutput = true;
          }
        }
      } catch {
        // Non-fatal: still record revision & recompute impact map honestly
      }
    }

    // Immediately invalidate any previous approvalToken so user MUST re-verify/re-confirm after revision!
    this.invalidateApprovalAfterRevision(plan, revision.constraintText);

    const { impactMap } = this.analyzeMergeImpact(input.mergeId);
    const deltaBrief = this.impactAnalyzer.buildRevisionDeltaBrief(revisions, impactMap);
    this.deltaBriefByMergeId.set(input.mergeId, deltaBrief);

    this.kernel.recordAuditEntry({
      action: 'constraint_revision',
      outcome: 'completed',
      mergeId: input.mergeId,
      ...(plan.taskId ? { taskId: plan.taskId } : {}),
      summary: `盘中修订约束：${revision.constraintText.slice(0, 120)}`,
    });

    const latestPlan = this.multiNodeMerge.getPlan(input.mergeId) ?? plan;
    this.emitChanged();
    return {
      revision,
      revisions: revisions.map((r) => ({ ...r })),
      impactMap,
      deltaBrief,
      plan: sanitizeMultiNodeMergePlanForPublic(latestPlan),
      appliedInlineToOutput,
    };
  }

  private invalidateApprovalAfterRevision(plan: MultiNodeMergePlan, reasonText: string): void {
    const slotPaths = this.multiNodeMerge.getAgentMergeSlotHostPaths(plan.mergeId);
    if (
      slotPaths &&
      plan.agentMergeSlot &&
      plan.agentMergeSlot.status !== 'cancelled' &&
      plan.agentMergeSlot.status !== 'committed'
    ) {
      try {
        this.multiNodeMerge.submitAgentMergeOutput(plan.mergeId, {
          summary: `人类盘中修订约束（${reasonText.slice(0, 100)}），旧确认令牌已作废，待重新核验`,
        });
        return;
      } catch {}
    }
    // For Layer 1/2 plans without open Layer 3 slot, toggling a file round-trip mints a fresh planRevision & token
    const firstFile = plan.filePlans[0];
    if (firstFile && plan.approvalToken) {
      try {
        const orig = firstFile.selected;
        this.multiNodeMerge.toggleFileSelection(plan.mergeId, firstFile.relativePath, !orig);
        this.multiNodeMerge.toggleFileSelection(plan.mergeId, firstFile.relativePath, orig);
      } catch {}
    }
  }

  private collectChannelACandidates(plan: MultiNodeMergePlan): ChannelACandidateFileInput[] {
    const liveTargetDir = this.resolveLiveTargetDirForPlan(plan);
    const slotPaths = this.multiNodeMerge.getAgentMergeSlotHostPaths(plan.mergeId);
    const stagingDir = plan.privateStagingDir;
    const candidatesByPath = new Map<string, ChannelACandidateFileInput>();

    const aliases = plan.selectedNodes.map((n) => n.alias);

    const addCandidatePath = (relPath: string) => {
      if (candidatesByPath.has(relPath)) return;
      const nodeContents: Record<string, Buffer> = {};
      const inputsBaseDir = slotPaths?.inputDirsByAlias.base
        ? slotPaths.inputDirsByAlias.base
        : stagingDir
          ? path.join(stagingDir, 'snapshots', 'base')
          : null;
      if (inputsBaseDir) {
        const b = readRegularFileSafe(inputsBaseDir, relPath);
        if (b) nodeContents.base = b;
      }
      for (const alias of aliases) {
        const dir = slotPaths?.inputDirsByAlias[alias]
          ? slotPaths.inputDirsByAlias[alias]!
          : stagingDir
            ? path.join(stagingDir, 'snapshots', alias)
            : null;
        if (dir) {
          const b = readRegularFileSafe(dir, relPath);
          if (b) nodeContents[alias] = b;
        }
      }
      const primaryBuf =
        (slotPaths?.outputDir ? readRegularFileSafe(slotPaths.outputDir, relPath) : null) ??
        (stagingDir ? readRegularFileSafe(path.join(stagingDir, 'staged'), relPath) : null) ??
        readRegularFileSafe(liveTargetDir, relPath) ??
        nodeContents.base ??
        Object.values(nodeContents)[0];

      if (primaryBuf || Object.keys(nodeContents).length > 0) {
        candidatesByPath.set(relPath, {
          relativePath: relPath,
          ...(primaryBuf ? { content: primaryBuf } : {}),
          ...(Object.keys(nodeContents).length > 0 ? { nodeContents } : {}),
        });
      }
    };

    for (const fp of plan.filePlans) {
      addCandidatePath(fp.relativePath);
    }

    // Also include top-level live context files (depth <= 2) so cross-file consistency files (e.g. theme.json) appear in outbound checklist
    const walkContext = (dir: string, relPrefix: string, depth: number) => {
      if (depth > 2 || candidatesByPath.size >= 40) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (candidatesByPath.size >= 40) return;
        if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '.DS_Store') continue;
        if (ent.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walkContext(full, rel, depth + 1);
        } else if (ent.isFile()) {
          addCandidatePath(rel);
        }
      }
    };
    walkContext(liveTargetDir, '', 0);

    return [...candidatesByPath.values()];
  }

  /** Builds a strictly sanitized per-file outbound manifest for Channel A review before any network call. */
  buildOutboundManifest(
    mergeId: string,
    userExcludedPaths?: readonly string[],
  ): StewardChannelAOutboundManifest {
    const policy = this.kernel.getPolicy();
    const provider = policy.llmProvider;
    if (!provider) {
      throw new TreeStewardError(
        'INVALID_POLICY',
        '尚未配置通道 A 模型提供方（请先在过程树管家抽屉填写端点与模型）',
      );
    }
    const plan = this.multiNodeMerge.getPlan(mergeId, { includeInternalPaths: true });
    if (!plan) {
      throw new TreeStewardError('INVALID_POLICY', `未找到合并方案 "${mergeId}"`);
    }
    const candidates = this.collectChannelACandidates(plan);
    return buildChannelAOutboundManifest({
      mergeId,
      planRevision: plan.planRevision ?? 1,
      providerKind: provider.kind,
      baseUrl: provider.baseUrl,
      model: provider.model,
      externalConsentGranted: provider.externalDataConsentGranted,
      candidates,
      ...(userExcludedPaths ? { userExcludedPaths } : {}),
      maxSingleFileRewriteBytes: provider.maxSingleFileRewriteBytes,
      maxTotalInputBytes: provider.maxTotalInputBytes,
      maxModelCalls: policy.maxModelCallsPerRun,
      now: this.now,
    });
  }

  /**
   * Executes Layer S1 Channel A lightweight LLM fusion + deterministic full-workspace audit +
   * optional 1-round repair inside the isolated Layer 3 `outputDir`, then runs host-independent
   * `submitAgentMergeOutput` + `verifyAgentMergeOutput` to freeze an immutable candidate & mint
   * a single-use `approvalToken` (model NEVER self-commits!).
   */
  async runChannelAFusion(input: RunChannelAFusionInput): Promise<{
    run: StewardChannelARunPublicView;
    manifest: StewardChannelAOutboundManifest;
    plan: Omit<MultiNodeMergePlan, 'privateStagingDir'>;
    slot: AgentMergeStagingSlotPublicView;
    impactMap: DecisionImpactMap;
    fusionResult: ChannelAFusionResult;
  }> {
    if (this.isRecoveryRequired()) {
      throw new TreeStewardError(
        'INVALID_POLICY',
        '当前处于工作区恢复锁定状态，请先完成恢复确认后再运行通道 A 融合',
      );
    }

    let policy = this.kernel.getPolicy();
    if (!policy.llmProvider) {
      throw new TreeStewardError(
        'INVALID_POLICY',
        '尚未配置通道 A 模型提供方（请先在过程树管家抽屉填写端点与模型）',
      );
    }
    if (input.externalConsentConfirmed === true && !policy.llmProvider.externalDataConsentGranted) {
      policy = this.kernel.updatePolicy({
        llmProvider: {
          kind: policy.llmProvider.kind,
          baseUrl: policy.llmProvider.baseUrl,
          model: policy.llmProvider.model,
          externalDataConsentGranted: true,
          timeoutMs: policy.llmProvider.timeoutMs,
          maxSingleFileRewriteBytes: policy.llmProvider.maxSingleFileRewriteBytes,
          maxTotalInputBytes: policy.llmProvider.maxTotalInputBytes,
        },
      });
    }
    const provider = policy.llmProvider!;

    const plan = this.multiNodeMerge.getPlan(input.mergeId, { includeInternalPaths: true });
    if (!plan) {
      throw new TreeStewardError('INVALID_POLICY', `未找到合并方案 "${input.mergeId}"`);
    }
    const liveTargetDir = this.resolveLiveTargetDirForPlan(plan);

    // Ensure isolated Layer 3 slot is open (promotes auto plan cleanly if needed)
    let slotPaths = this.multiNodeMerge.getAgentMergeSlotHostPaths(input.mergeId);
    if (!slotPaths) {
      if (plan.requiresAgentSlot) {
        this.multiNodeMerge.openAgentMergeSlot(input.mergeId);
      } else {
        this.multiNodeMerge.promoteToAgentSemanticSlot(input.mergeId);
      }
      slotPaths = this.multiNodeMerge.getAgentMergeSlotHostPaths(input.mergeId);
      if (this.syncFoldersToRunningVm) {
        await this.syncFoldersToRunningVm().catch(() => {});
      }
    }
    if (!slotPaths) {
      throw new TreeStewardError('INVALID_POLICY', '无法开启 Layer 3 隔离合并输出槽');
    }

    // Read encrypted API key (allowed empty for local loopback endpoints like Ollama)
    let apiKey: string | undefined;
    try {
      const secret = await this.kernel.getLlmApiKey();
      if (secret) apiKey = secret;
    } catch {
      // Allow loopback without key; non-loopback requests will report auth error from endpoint
    }

    const latestPlanBeforeRun =
      this.multiNodeMerge.getPlan(input.mergeId, { includeInternalPaths: true }) ?? plan;
    const candidates = this.collectChannelACandidates(latestPlanBeforeRun);
    const activeDecisions = this.humanDecisionStore.getActiveForBranch(
      latestPlanBeforeRun.targetBranchId,
      {
        ...(latestPlanBeforeRun.taskId ? { taskId: latestPlanBeforeRun.taskId } : {}),
        verifiedOnly: true,
        includePermanent: true,
        now: this.now(),
        limit: 32,
      },
    );
    const revisions = this.revisionsByMergeId.get(input.mergeId) ?? [];
    const activeConstraints: string[] = [
      ...activeDecisions.map((d) => d.summary),
      ...revisions.map((r) =>
        r.targetRelativePath && r.targetReplacementText
          ? `[已修订 ${r.targetRelativePath}] ${r.constraintText} → ${r.targetReplacementText}`
          : `[盘中修订] ${r.constraintText}`,
      ),
    ];

    const runId = `srun_${this.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const abortCtrl = new AbortController();
    this.activeAbortControllers.set(runId, {
      controller: abortCtrl,
      mergeId: input.mergeId,
      grantId: latestPlanBeforeRun.targetGrantId,
    });

    let recordedInitialRun = false;
    const trackRunProgress = (runView: StewardChannelARunPublicView) => {
      try {
        if (!recordedInitialRun) {
          this.kernel.recordRun(runView);
          recordedInitialRun = true;
        } else {
          this.kernel.updateRun(runView.runId, runView);
        }
      } catch {}
      this.emitChanged();
    };

    try {
      const fusionResult = await runChannelASemanticFusion({
        runId,
        mergeId: input.mergeId,
        planRevision: latestPlanBeforeRun.planRevision ?? 1,
        provider: {
          kind: provider.kind,
          baseUrl: provider.baseUrl,
          model: provider.model,
          ...(apiKey ? { apiKey } : {}),
          externalConsentGranted: provider.externalDataConsentGranted,
          maxSingleFileRewriteBytes: provider.maxSingleFileRewriteBytes,
          maxTotalInputBytes: provider.maxTotalInputBytes,
        },
        instruction: latestPlanBeforeRun.instruction,
        activeConstraints,
        candidates,
        ...(input.userExcludedPaths ? { userExcludedPaths: input.userExcludedPaths } : {}),
        outputDir: slotPaths.outputDir,
        maxModelCalls: policy.maxModelCallsPerRun,
        totalRunBudgetMs: policy.totalRunBudgetMs,
        enableSemanticAudit: policy.enableConsistencyAudit,
        deterministicAuditor: ({ stagedFilesByRelPath }) => {
          const simWorkspace = buildSimulatedMergedWorkspace({
            liveTargetDir,
            stagedFilesByRelPath,
          });
          const detMap = this.impactAnalyzer.analyze({
            mergeId: input.mergeId,
            planRevision: latestPlanBeforeRun.planRevision ?? 1,
            workspace: simWorkspace,
            mergeInstruction: latestPlanBeforeRun.instruction,
            activeDecisions,
            revisions,
            semanticAuditExecuted: false,
          });
          return {
            hasContradictions: detMap.summary.contradiction > 0 || detMap.summary.needsReview > 0,
            items: detMap.items,
            summary: detMap.coverageNote,
          };
        },
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        signal: abortCtrl.signal,
        now: this.now,
        onProgress: trackRunProgress,
      });

      if (abortCtrl.signal.aborted) {
        throw new TreeStewardError('INVALID_POLICY', '通道 A 融合已被中止');
      }

      // Host-independent submission & immutable candidate freeze (NEVER writes live mainline!)
      const agentIdentity: AgentSessionIdentity = {
        agentId: 'steward_channel_a',
        harness: 'steward-channel-a',
        label: `Steward (${provider.model})`,
      };
      this.multiNodeMerge.submitAgentMergeOutput(input.mergeId, {
        agent: agentIdentity,
        summary:
          fusionResult.run.summary ??
          `Steward 通道 A（${provider.model}）已完成 ${fusionResult.writtenRelativePaths.length} 个文件融合与自检`,
      });
      const verification = this.multiNodeMerge.verifyAgentMergeOutput(input.mergeId);

      // Recompute final DecisionImpactMap merging deterministic rules + tagged model_suggestion hints
      const { impactMap } = this.analyzeMergeImpact(input.mergeId, {
        modelAuditHints: fusionResult.modelAuditHints.map((h) => ({
          sourceKind: h.sourceKind,
          sourceId: h.sourceId,
          sourceSummary: h.sourceSummary,
          relativePath: h.relativePath,
          locationHint: h.locationHint,
          lineNumber: h.lineNumber,
          excerpt: h.excerpt,
          status: h.status,
          evidenceBasis: 'model_suggestion',
          explanation: h.explanation,
        })),
        semanticAuditExecuted: policy.enableConsistencyAudit,
      });

      const finalRun: StewardChannelARunPublicView = {
        ...fusionResult.run,
        status: verification.readyForHumanConfirm ? 'ready_for_confirm' : 'failed',
        ...(verification.slot.approvalToken
          ? { approvalToken: verification.slot.approvalToken }
          : {}),
        summary: verification.verificationSummary,
        updatedAt: this.now(),
        completedAt: this.now(),
      };
      trackRunProgress(finalRun);

      this.kernel.recordAuditEntry({
        action: 'channel_a_run',
        outcome: verification.readyForHumanConfirm ? 'completed' : 'degraded',
        mergeId: input.mergeId,
        ...(latestPlanBeforeRun.taskId ? { taskId: latestPlanBeforeRun.taskId } : {}),
        summary: `通道 A 融合结束（${finalRun.callCount}/${finalRun.maxCalls} 次调用，写入 ${fusionResult.writtenRelativePaths.length} 个隔离文件，${verification.readyForHumanConfirm ? '已冻结待人工确认' : '未就绪'}）`,
      });

      this.emitChanged();
      return {
        run: finalRun,
        manifest: fusionResult.manifest,
        plan: sanitizeMultiNodeMergePlanForPublic(verification.plan),
        slot: verification.slot,
        impactMap,
        fusionResult,
      };
    } catch (err) {
      const isAborted =
        abortCtrl.signal.aborted ||
        (err && typeof err === 'object' && (err as { code?: string }).code === 'ABORTED');
      const errMsg = err instanceof Error ? err.message : String(err);
      if (recordedInitialRun) {
        try {
          this.kernel.updateRun(runId, {
            status: isAborted ? 'cancelled' : 'failed',
            error: errMsg,
            updatedAt: this.now(),
            completedAt: this.now(),
          });
        } catch {}
      }
      this.kernel.recordAuditEntry({
        action: 'channel_a_run',
        outcome: isAborted ? 'cancelled' : 'error',
        mergeId: input.mergeId,
        ...(latestPlanBeforeRun.taskId ? { taskId: latestPlanBeforeRun.taskId } : {}),
        summary: isAborted ? '通道 A 融合已中止' : `通道 A 融合失败：${errMsg.slice(0, 180)}`,
        reason: errMsg.slice(0, 180),
      });
      this.emitChanged();
      throw err;
    } finally {
      this.activeAbortControllers.delete(runId);
    }
  }

  cancelActiveRun(runId?: string, reason = 'cancelled_by_user'): { cancelledRunIds: string[] } {
    const cancelledRunIds: string[] = [];
    for (const [id, entry] of [...this.activeAbortControllers.entries()]) {
      if (runId && id !== runId) continue;
      try {
        entry.controller.abort(reason);
      } catch {}
      this.activeAbortControllers.delete(id);
      cancelledRunIds.push(id);
      try {
        this.kernel.updateRun(id, {
          status: 'cancelled',
          error: reason,
          updatedAt: this.now(),
          completedAt: this.now(),
        });
      } catch {}
    }
    if (cancelledRunIds.length > 0) {
      this.kernel.recordAuditEntry({
        action: 'channel_a_run',
        outcome: 'cancelled',
        summary: `已中止 ${cancelledRunIds.length} 个活跃通道 A 运行（${reason}）`,
        reason,
      });
      this.emitChanged();
    }
    return { cancelledRunIds };
  }

  abortActiveRuns(reason: string): { cancelledRunIds: string[] } {
    return this.cancelActiveRun(undefined, reason);
  }

  onGrantRevoked(grantId: string, newGrantGeneration: number, reason = 'grant_revoked'): void {
    try {
      this.kernel.revokeTaskScopesForGrant(grantId, newGrantGeneration, reason);
    } catch {}
    for (const [id, entry] of [...this.activeAbortControllers.entries()]) {
      if (entry.grantId !== grantId) continue;
      this.cancelActiveRun(id, reason);
    }
    this.emitChanged();
  }

  clearMergeState(mergeId: string): void {
    this.revisionsByMergeId.delete(mergeId);
    this.impactMapByMergeId.delete(mergeId);
    this.deltaBriefByMergeId.delete(mergeId);
    if (this.activeImpactMergeId === mergeId) {
      this.activeImpactMergeId = null;
    }
  }
}
