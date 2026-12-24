/**
 * Stage 8A End-to-End Acceptance & Redline Audit Suite:
 * 1. Layer S0 Deterministic Steward Kernel + ElectronSafeStorageSecretStore + Startup Crash Recovery.
 * 2. Codex §4 Act 1 Full AI Salon Walkthrough (A+B Merge, 100% Offline Zero API Key, Mid-Flight
 *    Human Constraint Revision, Inline Sentence Edit in Isolated outputDir Only, Token Invalidation).
 * 3. Layer S1 Channel A End-to-End Loop (Outbound Manifest Exclusions, External Consent Gate,
 *    Mock fetchImpl Zero-Leak Audit, Frozen Immutable Candidate + Single-Use approvalToken ->
 *    Human-Confirmed Multi-Parent DAG Commit, and Mid-Flight AbortSignal Cancellation).
 * 4. Stage 8A Global Security, Preload & UI Redlines Audit (15 MCP Tools, 26 Guest RPCs,
 *    5-Button Glass Topbar, Zero Unsafe DOM/window.blur/window.confirm, Strict CSP,
 *    dist/ui === src/ui Parity, Zero Personal Paths, packages/macos-vm/bin/* Untouched).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ApfsFolderTimeMachine,
  DesiredMountTable,
  DurableOperationLog,
  ExplorationSlotManager,
  HumanDecisionStore,
  InMemoryStewardSecretStore,
  M1_MCP_TOOLS,
  MAIN_BRANCH_ID,
  MultiNodeMergeOrchestrator,
  ProcessTreeStore,
  TreeStewardError,
} from '@batonpass/core';
import {
  GUEST_CALL_METHODS,
  type AgentSessionIdentity,
  type FloorSnapshot,
  type SharedFolderGrant,
  type VmLifecycleState,
  type VmTimelineCheckpoint,
} from '@batonpass/protocol';
import {
  ElectronSafeStorageSecretStore,
  StewardHostService,
  type SafeStorageAdapter,
} from '../src/main/steward-host-service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const uiDir = path.join(repoRoot, 'apps', 'batonpass', 'src', 'ui');
const distUiDir = path.join(repoRoot, 'apps', 'batonpass', 'dist', 'ui');

const DSH_AGENT: AgentSessionIdentity = {
  agentId: 'dsh-salon-1',
  harness: 'dsh',
  label: 'dsh · 现场编程方案',
};

const CLAUDE_AGENT: AgentSessionIdentity = {
  agentId: 'claude-salon-2',
  harness: 'claude-code',
  label: 'Claude Code · 圆桌互动方案',
};

const tmpDirsToClean: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirsToClean.push(dir);
  return dir;
}

function makeWritableRecursive(target: string): void {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.chmodSync(target, 0o700);
      for (const entry of fs.readdirSync(target)) {
        makeWritableRecursive(path.join(target, entry));
      }
    } else if (st.isFile()) {
      fs.chmodSync(target, 0o600);
    }
  } catch {
    // ignore cleanup prep
  }
}

afterEach(() => {
  while (tmpDirsToClean.length > 0) {
    const dir = tmpDirsToClean.pop()!;
    makeWritableRecursive(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeFloor(
  state: FloorSnapshot['state'],
  canAgentAct: boolean,
  canAgentObserve = true,
  epoch = 1,
): FloorSnapshot {
  return {
    seatId: 'vm_macos',
    state,
    epoch,
    canAgentObserve,
    canAgentAct,
    canHumanInteract: state === 'Human' || state === 'TakingOver',
    updatedAt: 1_768_000_000_000,
  };
}

function makeMockSafeStorage(available: boolean): SafeStorageAdapter {
  const xorKey = 0x5a;
  return {
    isEncryptionAvailable: () => available,
    encryptString(plainText: string): Buffer {
      const raw = Buffer.from(`ENC_V1::${plainText}`, 'utf8');
      return Buffer.from(raw.map((b) => b ^ xorKey));
    },
    decryptString(encrypted: Buffer): string {
      const decoded = Buffer.from(encrypted.map((b) => b ^ xorKey)).toString('utf8');
      if (!decoded.startsWith('ENC_V1::')) {
        throw new Error('Decryption failed');
      }
      return decoded.slice('ENC_V1::'.length);
    },
  };
}

function makeOpenAiJsonResponse(contentObj: unknown, finishReason = 'stop'): Response {
  const payload = {
    id: `chatcmpl_${crypto.randomBytes(4).toString('hex')}`,
    choices: [
      {
        index: 0,
        finish_reason: finishReason,
        message: {
          role: 'assistant',
          content: typeof contentObj === 'string' ? contentObj : JSON.stringify(contentObj),
        },
      },
    ],
  };
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

interface Stage8AFixture {
  rootDir: string;
  homeDir: string;
  stateDir: string;
  workspaceDir: string;
  snapshotsDir: string;
  slotsDir: string;
  stagingDir: string;
  logDir: string;
  grant: SharedFolderGrant;
  grantGeneration: number;
  vmState: VmLifecycleState;
  floor: FloorSnapshot;
  recoveryRequired: boolean;
  tree: ProcessTreeStore;
  timeMachine: ApfsFolderTimeMachine;
  mountTable: DesiredMountTable;
  slotManager: ExplorationSlotManager;
  operationLog: DurableOperationLog;
  decisions: HumanDecisionStore;
  orchestrator: MultiNodeMergeOrchestrator;
  now: () => number;
  sealOnBranch: (
    branchId: string,
    label: string,
    seq: number,
    agent?: AgentSessionIdentity,
  ) => Promise<{ nodeId: string; snapshotId: string }>;
}

function createStage8AFixture(prefix: string): Stage8AFixture {
  const rootDir = makeTempDir(prefix);
  const homeDir = path.join(rootDir, 'home');
  const stateDir = path.join(homeDir, '.batonpass');
  const workspaceDir = path.join(homeDir, 'Workspaces', 'ai-salon');
  const snapshotsDir = path.join(stateDir, 'snapshots');
  const slotsDir = path.join(stateDir, 'exploration-slots');
  const stagingDir = path.join(stateDir, 'merge-staging');
  const logDir = path.join(stateDir, 'operation-log');

  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const priv of [stateDir, snapshotsDir, slotsDir, stagingDir, logDir]) {
    fs.mkdirSync(priv, { recursive: true, mode: 0o700 });
    fs.chmodSync(priv, 0o700);
  }

  let clock = 1_768_000_000_000;
  const now = (): number => {
    clock += 100;
    return clock;
  };

  const grant: SharedFolderGrant = {
    id: 'grant-salon-main',
    hostPath: workspaceDir,
    mountName: 'ai-salon',
    mode: 'rw',
    enabled: true,
    addedAt: now(),
  };

  const tree = new ProcessTreeStore({
    storePath: path.join(stateDir, 'process-tree.json'),
    now,
  });
  const timeMachine = new ApfsFolderTimeMachine({
    snapshotsDir,
    homeDir,
    maxSnapshotsPerGrant: 32,
    cloneBinaryPath: '/nonexistent/force-node-copy',
  });
  const mountTable = new DesiredMountTable({
    homeDir,
    protectedRoots: [slotsDir, stagingDir, snapshotsDir],
    initialGrantGeneration: 1,
    now,
  });
  mountTable.upsertUserShare(
    {
      mountName: grant.mountName,
      hostPath: grant.hostPath,
      readOnly: false,
      grantId: grant.id,
    },
    { grantGeneration: 1 },
  );

  const slotManager = new ExplorationSlotManager({
    slotsDir,
    mountTable,
    timeMachine,
    resolveGrant: (gid) => (gid === grant.id ? grant : null),
    cloneBinaryPath: '/nonexistent/force-node-copy',
    now,
  });
  const operationLog = new DurableOperationLog({ logDir, now });
  const decisions = new HumanDecisionStore({
    storePath: path.join(stateDir, 'human-decisions.json'),
    now,
  });

  const fx: Stage8AFixture = {
    rootDir,
    homeDir,
    stateDir,
    workspaceDir,
    snapshotsDir,
    slotsDir,
    stagingDir,
    logDir,
    grant,
    grantGeneration: 1,
    vmState: 'running',
    floor: makeFloor('Agent', true, true, 1),
    recoveryRequired: false,
    tree,
    timeMachine,
    mountTable,
    slotManager,
    operationLog,
    decisions,
    orchestrator: null as unknown as MultiNodeMergeOrchestrator,
    now,
    sealOnBranch: async (branchId, label, seq, agent) => {
      const snap = await timeMachine.createSnapshot(grant, label, {
        protectedSnapshotIds: tree.getProtectedSnapshotIdsByGrant().get(grant.id) ?? [],
      });
      const cp: VmTimelineCheckpoint = {
        checkpointId: `cp_${seq}_${crypto.randomBytes(3).toString('hex')}`,
        seq,
        timestamp: now(),
        label,
        trigger: 'manual',
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
            snapshotId: snap.snapshotId,
            fileCount: snap.fileCount,
            method: snap.method,
          },
        ],
        changedFileCount: snap.fileCount,
      };
      const node = tree.recordSealedCheckpoint(cp, {
        branchId,
        ...(agent ? { agent } : {}),
      });
      return { nodeId: node.nodeId, snapshotId: snap.snapshotId };
    },
  };

  fx.orchestrator = new MultiNodeMergeOrchestrator({
    stagingDir,
    processTree: tree,
    timeMachine,
    mountTable,
    operationLog,
    humanDecisions: decisions,
    resolveGrant: (gid) => (gid === grant.id ? grant : null),
    verifyGrantValid: (gid) => {
      if (gid !== grant.id || !grant.enabled || grant.mode !== 'rw') {
        return { valid: false, reason: 'Source grant revoked or disabled' };
      }
      return { valid: true };
    },
    now,
  });

  return fx;
}

function createSalonBranches(fx: Stage8AFixture): Promise<{
  base: { nodeId: string; snapshotId: string };
  branchA: { branchId: string; nodeId: string; snapshotId: string };
  branchB: { branchId: string; nodeId: string; snapshotId: string };
}> {
  return (async () => {
    // Base LCA on main
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'theme.json'),
      JSON.stringify({ venue: 'TechHub 3F', budgetTier: 'low', seating: 'roundtable' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'plan.md'),
      [
        '# AI 产品沙龙议程',
        '',
        '## 开场与定位',
        '14:00 在 TechHub 3F 准时签到开场。',
        '',
        '## 互动环节',
        '采用分桌讨论，每桌 6 人围绕产品案例交流。',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'guest-welcome.md'),
      [
        '# 嘉宾欢迎函',
        '',
        '欢迎参加本次 AI 产品沙龙，期待与您在 TechHub 3F 围桌交流。',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'budget.md'),
      [
        '# 沙龙预算与茶歇',
        '',
        '- 场地：免费合作空间',
        '- 茶歇：基础瓶装水与简餐，总预算不超过 800 元（低预算不涨）。',
        '',
      ].join('\n'),
      'utf8',
    );
    const base = await fx.sealOnBranch(MAIN_BRANCH_ID, '沙龙基线 Base', 1);

    // Branch A (dsh): adds Live Coding + retains 分桌讨论
    const brARec = fx.tree.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: 'A · 现场编程版',
      premise: '加入 30 分钟现场编程演示',
      assignedHarness: DSH_AGENT,
      exploreMode: 'directory_slot',
    });
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'plan.md'),
      [
        '# AI 产品沙龙议程',
        '',
        '## 开场与定位',
        '14:00 在 TechHub 3F 准时签到开场。',
        '',
        '## 现场编程 Live Coding',
        '14:30 由工程师现场演示原型搭建（需投影仪与稳定电源）。',
        '',
        '## 互动环节',
        '采用分桌讨论，每桌 6 人围绕产品案例交流。',
        '',
      ].join('\n'),
      'utf8',
    );
    const aSealed = await fx.sealOnBranch(brARec.branch.branchId, 'A · 现场编程终稿', 2, DSH_AGENT);

    // Branch B (claude-code): enriches 圆桌互动 + 围桌交流 while preserving low budget
    await fx.timeMachine.restoreSnapshot(fx.grant, base.snapshotId);
    const brBRec = fx.tree.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: 'B · 圆桌互动版',
      premise: '强化深度圆桌讨论与欢迎函氛围',
      assignedHarness: CLAUDE_AGENT,
      exploreMode: 'directory_slot',
    });
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'plan.md'),
      [
        '# AI 产品沙龙议程',
        '',
        '## 开场与定位',
        '14:00 在 TechHub 3F 准时签到开场。',
        '',
        '## 互动环节',
        '采用深度圆桌互动与分桌讨论，每桌配备一名引导员。',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'guest-welcome.md'),
      [
        '# 嘉宾欢迎函',
        '',
        '欢迎莅临本次 AI 产品沙龙！现场将安排温暖的围桌交流与分组共创。',
        '',
      ].join('\n'),
      'utf8',
    );
    const bSealed = await fx.sealOnBranch(
      brBRec.branch.branchId,
      'B · 圆桌互动终稿',
      3,
      CLAUDE_AGENT,
    );

    // Restore live main workspace back to Base LCA before merge
    await fx.timeMachine.restoreSnapshot(fx.grant, base.snapshotId);
    return {
      base,
      branchA: { branchId: brARec.branch.branchId, ...aSealed },
      branchB: { branchId: brBRec.branch.branchId, ...bSealed },
    };
  })();
}

// ===========================================================================
// 1. Layer S0 Deterministic Steward + ElectronSafeStorageSecretStore + Recovery
// ===========================================================================

describe('Stage 8A Scenario 1 — Layer S0 Steward Kernel, SafeStorage & Startup Recovery', () => {
  it('enforces Codex Q1 defaults, task-scope/rate/floor/revocation gates, fail-closed encrypted SecretStore, and startup crash recovery', async () => {
    const fx = createStage8AFixture('bp-s8a-s0-');
    fs.writeFileSync(path.join(fx.workspaceDir, 'readme.md'), '# Seed\n', 'utf8');
    const base = await fx.sealOnBranch(MAIN_BRANCH_ID, 'S0 基线', 1);

    // 1a. Default new task policy -> 'ask_human'; upgrade from legacyExplorationEnabled=false -> preserves 'off'
    const stewardDefault = new StewardHostService({
      stateDir: fx.stateDir,
      secretStore: new InMemoryStewardSecretStore(),
      multiNodeMerge: fx.orchestrator,
      explorationSlots: fx.slotManager,
      humanDecisionStore: fx.decisions,
      resolveGrant: (gid) => (gid === fx.grant.id ? fx.grant : null),
      getGrantGeneration: () => fx.grantGeneration,
      getVmState: () => fx.vmState,
      getFloorSnapshot: () => fx.floor,
      isRecoveryRequired: () => fx.recoveryRequired,
      now: fx.now,
    });
    assert.equal(stewardDefault.kernel.getPolicy().explorationApprovalMode, 'ask_human');

    const legacyDir = path.join(fx.rootDir, 'legacy-state');
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(legacyDir, 0o700);
    const stewardLegacyOff = new StewardHostService({
      stateDir: legacyDir,
      secretStore: new InMemoryStewardSecretStore(),
      legacyExplorationEnabled: false,
      multiNodeMerge: fx.orchestrator,
      explorationSlots: fx.slotManager,
      humanDecisionStore: fx.decisions,
      resolveGrant: (gid) => (gid === fx.grant.id ? fx.grant : null),
      getGrantGeneration: () => fx.grantGeneration,
      getVmState: () => fx.vmState,
      getFloorSnapshot: () => fx.floor,
      isRecoveryRequired: () => fx.recoveryRequired,
      now: fx.now,
    });
    assert.equal(
      stewardLegacyOff.kernel.getPolicy().explorationApprovalMode,
      'off',
      'Upgrade from legacyExplorationEnabled=false MUST preserve off and never silently auto-enable',
    );

    // 1b. Task scope authorization + rate limit + Reconciling/Human floor guards + onGrantRevoked
    const unauth = stewardDefault.evaluateAgentExploreRequest({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      premise: '探索方案 A',
      harness: 'dsh',
    });
    assert.equal(unauth.verdict, 'needs_human_confirm');

    const scope = stewardDefault.authorizeTaskScope({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      allowedHarnesses: ['dsh'],
      maxSlots: 2,
      maxBranches: 4,
      allowExternalLlm: false,
      ttlMs: 60_000,
    });
    assert.ok(scope.scopeId);

    // Matching harness inside scope -> approve!
    const ok1 = stewardDefault.evaluateAgentExploreRequest({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      premise: 'dsh 在任务范围内开槽',
      harness: 'dsh',
      scopeId: scope.scopeId,
    });
    assert.equal(ok1.verdict, 'approve');

    // Unlisted harness -> NOT approve
    const wrongHarness = stewardDefault.evaluateAgentExploreRequest({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      premise: 'claude 不在 allowedHarnesses 内',
      harness: 'claude-code',
    });
    assert.notEqual(wrongHarness.verdict, 'approve');

    // Reconciling floor (`canAgentAct: false`) -> hard deny!
    fx.floor = makeFloor('Reconciling', false, true, 2);
    const blockedReconciling = stewardDefault.evaluateAgentExploreRequest({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      premise: 'Reconciling 态必须拒绝',
      harness: 'dsh',
      scopeId: scope.scopeId,
    });
    assert.equal(blockedReconciling.verdict, 'deny');

    // Human takeover floor (`canAgentAct: false`) -> hard deny!
    fx.floor = makeFloor('Human', false, false, 3);
    const blockedHuman = stewardDefault.evaluateAgentExploreRequest({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      premise: 'Human 态必须拒绝',
      harness: 'dsh',
      scopeId: scope.scopeId,
    });
    assert.equal(blockedHuman.verdict, 'deny');

    // Restore Agent floor & test per-harness rate cap (set cap=2, 1 already consumed above)
    fx.floor = makeFloor('Agent', true, true, 4);
    stewardDefault.updatePolicy({ maxAutoApprovalsPerMinutePerHarness: 2 });
    const ok2 = stewardDefault.evaluateAgentExploreRequest({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      premise: '第 2 次在速率内',
      harness: 'dsh',
      scopeId: scope.scopeId,
    });
    assert.equal(ok2.verdict, 'approve');
    const rateLimited = stewardDefault.evaluateAgentExploreRequest({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      premise: '第 3 次触发每分钟速率上限',
      harness: 'dsh',
      scopeId: scope.scopeId,
    });
    assert.notEqual(rateLimited.verdict, 'approve');

    // Revoke grant -> immediately invalidates scope & rejects subsequent requests!
    stewardDefault.updatePolicy({ maxAutoApprovalsPerMinutePerHarness: 10 });
    fx.grantGeneration += 1;
    stewardDefault.onGrantRevoked(fx.grant.id, fx.grantGeneration, 'user_revoked_folder');
    assert.equal(stewardDefault.getPublicSnapshot().activeTaskScopes.length, 0);
    const afterRevoke = stewardDefault.evaluateAgentExploreRequest({
      taskId: 'task-salon',
      grantId: fx.grant.id,
      baseNodeId: base.nodeId,
      premise: '撤权后必须拒批',
      harness: 'dsh',
      scopeId: scope.scopeId,
    });
    assert.notEqual(afterRevoke.verdict, 'approve');

    // 1c. ElectronSafeStorageSecretStore: fail-closed when unavailable, atomic 0o600 ciphertext when available, reject Library/Caches
    const unavailFile = path.join(fx.stateDir, 'unavail-secrets.enc');
    const storeUnavail = new ElectronSafeStorageSecretStore({
      filePath: unavailFile,
      safeStorage: makeMockSafeStorage(false),
    });
    assert.throws(
      () => storeUnavail.setSecret('steward.llm.apiKey', 'sk-never-write-plaintext'),
      (err: unknown) => err instanceof TreeStewardError && err.code === 'SECRET_STORE_UNAVAILABLE',
    );
    assert.equal(fs.existsSync(unavailFile), false, 'Unavailable safeStorage MUST NOT create plaintext secret file');

    const fakeCachesSecret = path.join(fx.rootDir, 'Library', 'Caches', 'steward-secrets.enc');
    assert.throws(
      () =>
        new ElectronSafeStorageSecretStore({
          filePath: fakeCachesSecret,
          safeStorage: makeMockSafeStorage(true),
        }),
      (err: unknown) => err instanceof TreeStewardError && err.code === 'INVALID_STORE',
    );

    const encFile = path.join(fx.stateDir, 'steward-secrets.enc');
    const storeEnc = new ElectronSafeStorageSecretStore({
      filePath: encFile,
      safeStorage: makeMockSafeStorage(true),
    });
    const secretVal = 'sk-encrypted-key-8a-only-ciphertext';
    storeEnc.setSecret('steward.llm.apiKey', secretVal);
    assert.equal(storeEnc.hasSecret('steward.llm.apiKey'), true);
    assert.equal(storeEnc.getSecret('steward.llm.apiKey'), secretVal);
    assert.equal(fs.lstatSync(encFile).mode & 0o777, 0o600, 'Encrypted secrets file MUST be 0o600');
    assert.equal(
      fs.readFileSync(encFile, 'utf8').includes(secretVal),
      false,
      'Encrypted secrets file MUST NEVER contain plaintext API key',
    );
    storeEnc.deleteSecret('steward.llm.apiKey');
    assert.equal(storeEnc.hasSecret('steward.llm.apiKey'), false);
    assert.equal(storeEnc.getSecret('steward.llm.apiKey'), null);

    // 1d. Startup crash recovery: dangling `fusing` run transitions to `interrupted_after_restart` with zero live writes
    const liveReadmeBefore = sha256File(path.join(fx.workspaceDir, 'readme.md'));
    stewardDefault.kernel.recordRun({
      runId: 'srun_crashed_mid_fusion',
      mergeId: 'mrg_crashed',
      planRevision: 1,
      status: 'fusing',
      executor: 'channel_a_llm',
      approvedRelativePaths: ['plan.md'],
      excludedRelativePaths: [],
      callCount: 1,
      maxCalls: 4,
      startedAt: fx.now(),
      updatedAt: fx.now(),
      approvalToken: 'tok_should_clear_on_restart',
    });

    const restarted = new StewardHostService({
      stateDir: fx.stateDir,
      secretStore: new InMemoryStewardSecretStore(),
      multiNodeMerge: fx.orchestrator,
      explorationSlots: fx.slotManager,
      humanDecisionStore: fx.decisions,
      resolveGrant: (gid) => (gid === fx.grant.id ? fx.grant : null),
      getGrantGeneration: () => fx.grantGeneration,
      getVmState: () => fx.vmState,
      getFloorSnapshot: () => fx.floor,
      isRecoveryRequired: () => fx.recoveryRequired,
      now: fx.now,
    });
    const recoveredRun = restarted.kernel.getRun('srun_crashed_mid_fusion');
    assert.ok(recoveredRun);
    assert.equal(recoveredRun.status, 'interrupted_after_restart');
    assert.equal(recoveredRun.approvalToken, undefined);
    assert.ok(
      restarted.getPublicSnapshot().recentAudit.some((e) => e.action === 'startup_reconcile'),
    );
    assert.equal(sha256File(path.join(fx.workspaceDir, 'readme.md')), liveReadmeBefore);
  });
});

// ===========================================================================
// 2. Codex §4 Act 1 Full Salon Walkthrough (100% Offline, ZERO API Key!)
// ===========================================================================

describe('Stage 8A Scenario 2 — Codex §4 Act 1 AI Salon Walkthrough (100% Offline Zero Key)', () => {
  it('analyzes impact offline, flags seating contradictions while preserving budget.md, invalidates old approvalToken, and applies inline edit strictly inside outputDir', async () => {
    const fx = createStage8AFixture('bp-s8a-salon-offline-');
    const { branchA, branchB } = await createSalonBranches(fx);

    const livePlanBefore = fs.readFileSync(path.join(fx.workspaceDir, 'plan.md'), 'utf8');
    const liveWelcomeBefore = fs.readFileSync(
      path.join(fx.workspaceDir, 'guest-welcome.md'),
      'utf8',
    );
    const liveBudgetBefore = fs.readFileSync(path.join(fx.workspaceDir, 'budget.md'), 'utf8');

    const steward = new StewardHostService({
      stateDir: fx.stateDir,
      secretStore: new InMemoryStewardSecretStore(),
      multiNodeMerge: fx.orchestrator,
      explorationSlots: fx.slotManager,
      humanDecisionStore: fx.decisions,
      resolveGrant: (gid) => (gid === fx.grant.id ? fx.grant : null),
      getGrantGeneration: () => fx.grantGeneration,
      getVmState: () => fx.vmState,
      getFloorSnapshot: () => fx.floor,
      isRecoveryRequired: () => fx.recoveryRequired,
      now: fx.now,
    });

    // Plan A+B salon merge & open isolated Layer 3 merge_slot with initial combined draft
    const plan = await fx.orchestrator.planMultiNodeMerge({
      taskId: 'task-salon-act1',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [branchA.nodeId, branchB.nodeId],
      mergeMode: 'agent_semantic',
      instruction: '保留 A 的现场编程和 B 的圆桌互动，预算不涨',
    });
    fx.orchestrator.openAgentMergeSlot(plan.mergeId);
    const slotPaths = fx.orchestrator.getAgentMergeSlotHostPaths(plan.mergeId)!;

    fs.writeFileSync(
      path.join(slotPaths.outputDir, 'plan.md'),
      [
        '# AI 产品沙龙议程',
        '',
        '## 现场编程 Live Coding',
        '14:30 现场演示原型搭建。',
        '',
        '## 互动环节',
        '15:15 开展分桌讨论，每桌 6 人围绕产品案例交流。',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(slotPaths.outputDir, 'guest-welcome.md'),
      '# 嘉宾欢迎函\n\n欢迎参加本次 AI 产品沙龙！现场安排温暖的围桌交流。\n',
      'utf8',
    );

    // Freeze an initial verified candidate and obtain `oldApprovalToken`
    fx.orchestrator.submitAgentMergeOutput(plan.mergeId, {
      agent: DSH_AGENT,
      summary: '初版 A+B 沙龙融合草稿',
    });
    const verifiedInitial = fx.orchestrator.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verifiedInitial.readyForHumanConfirm, true);
    const oldApprovalToken = verifiedInitial.slot.approvalToken!;
    assert.ok(oldApprovalToken);

    // 2a. Offline zero-API-key impact analysis
    const initialScan = steward.analyzeMergeImpact(plan.mergeId);
    assert.equal(initialScan.impactMap.semanticAuditApplied, false);
    assert.ok(initialScan.impactMap.coverageNote.length > 0);
    for (const item of initialScan.impactMap.items) {
      assert.ok(
        item.evidenceBasis === 'deterministic_rule' || item.evidenceBasis === 'exact_quote',
        `Offline impact item must use deterministic_rule or exact_quote, got "${item.evidenceBasis}"`,
      );
    }

    // 2b. Mid-flight human constraint revision: "实际场地只能提供固定排椅"
    const rev1 = steward.applyHumanRevision({
      mergeId: plan.mergeId,
      constraintText: '实际场地只能提供固定排椅',
    });
    assert.ok(rev1.deltaBrief.markdown.length > 0, 'Expected zero-key RevisionDeltaBrief for DSH');

    // `plan.md` & `guest-welcome.md` MUST surface seating contradiction / needs_review, while `budget.md` is preserved_unaffected!
    const planFlagged = rev1.impactMap.items.find(
      (i) =>
        i.relativePath === 'plan.md' &&
        (i.status === 'contradiction' || i.status === 'needs_review'),
    );
    const welcomeFlagged = rev1.impactMap.items.find(
      (i) =>
        i.relativePath === 'guest-welcome.md' &&
        (i.status === 'contradiction' || i.status === 'needs_review'),
    );
    const budgetPreserved = rev1.impactMap.items.find(
      (i) => i.relativePath === 'budget.md' && i.status === 'preserved_unaffected',
    );
    assert.ok(planFlagged, 'plan.md (分桌讨论) MUST be flagged when venue switches to 固定排椅');
    assert.ok(
      welcomeFlagged,
      'guest-welcome.md (围桌交流) MUST be flagged when venue switches to 固定排椅',
    );
    assert.ok(budgetPreserved, 'budget.md MUST be explicitly marked preserved_unaffected');

    // Old approvalToken MUST be immediately invalidated after revision!
    const staleCommit1 = await fx.orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: oldApprovalToken,
    });
    assert.equal(staleCommit1.status, 'rejected_approval_stale');
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'plan.md'), 'utf8'), livePlanBefore);

    // 2c. Inline sentence edit on `plan.md` ("前后排结对讨论") -> writes ONLY to isolated outputDir!
    const rev2 = steward.applyHumanRevision({
      mergeId: plan.mergeId,
      constraintText: '将分桌讨论改为前后排结对讨论',
      targetImpactId: planFlagged.impactId,
      targetRelativePath: 'plan.md',
      targetReplacementText: '15:15 开展前后排结对讨论，每组 2 人适配固定排椅。',
    });
    assert.equal(rev2.appliedInlineToOutput, true);
    assert.ok(
      fs.readFileSync(path.join(slotPaths.outputDir, 'plan.md'), 'utf8').includes('前后排结对讨论'),
      'Isolated outputDir/plan.md MUST reflect inline human sentence edit',
    );
    // Live workspace MUST STILL be 100% UNTOUCHED!
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'plan.md'), 'utf8'), livePlanBefore);
    assert.equal(
      fs.readFileSync(path.join(fx.workspaceDir, 'guest-welcome.md'), 'utf8'),
      liveWelcomeBefore,
    );
    assert.equal(
      fs.readFileSync(path.join(fx.workspaceDir, 'budget.md'), 'utf8'),
      liveBudgetBefore,
    );

    // Re-attempting commit with oldApprovalToken without re-verify MUST STILL fail closed!
    const staleCommit2 = await fx.orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: oldApprovalToken,
    });
    assert.equal(staleCommit2.status, 'rejected_approval_stale');
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'plan.md'), 'utf8'), livePlanBefore);
  });
});

// ===========================================================================
// 3. Layer S1 Channel A Full Loop (Mock fetchImpl + AbortSignal + DAG Commit)
// ===========================================================================

describe('Stage 8A Scenario 3 — Layer S1 Channel A Outbound Gate, Fusion, DAG Commit & Abort', () => {
  it('enforces outbound exclusions & external consent, leaks zero excluded/secret bytes, freezes candidate for human-confirmed multi-parent DAG commit, and aborts live runs on takeover', async () => {
    const fx = createStage8AFixture('bp-s8a-channel-a-');
    const { branchA, branchB } = await createSalonBranches(fx);

    // Add files that Channel A outbound manifest MUST exclude!
    const ENV_SECRET = 'DB_PASSWORD=DO_NOT_EXFIL_ENV_SECRET_8A';
    const OVERSIZED_MARKER = 'OVERSIZED_CONTENT_MARKER_DO_NOT_SEND';
    const USER_UNCHECKED_MARKER = 'USER_UNCHECKED_PRIVATE_MEMO_SECRET';
    const API_KEY_SECRET = 'sk-channel-a-live-secret-key-8a-9999';

    fs.writeFileSync(path.join(fx.workspaceDir, '.env'), `${ENV_SECRET}\n`, 'utf8');
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'banner.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'huge-notes.md'),
      `# Huge\n${OVERSIZED_MARKER}\n${'x'.repeat(36 * 1024)}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'private-memo.md'),
      `# 私有备忘\n${USER_UNCHECKED_MARKER}\n`,
      'utf8',
    );

    const livePlanBefore = fs.readFileSync(path.join(fx.workspaceDir, 'plan.md'), 'utf8');
    const liveWelcomeBefore = fs.readFileSync(
      path.join(fx.workspaceDir, 'guest-welcome.md'),
      'utf8',
    );

    const capturedBodies: string[] = [];
    let callCount = 0;
    let planFileId = '';
    let welcomeFileId = '';

    const mockFetch: typeof fetch = async (_url, init) => {
      callCount += 1;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      capturedBodies.push(bodyStr);

      if (callCount === 1) {
        // Call 1: Fusion writes aligned plan.md + initial guest-welcome.md (deliberately leaves one phrase for repair!)
        return makeOpenAiJsonResponse({
          summary: '通道 A 首次融合 A 现场编程 + B 互动与固定排椅',
          files: [
            {
              fileId: planFileId,
              action: 'replace',
              content:
                '# AI 产品沙龙议程\n\n## 现场编程 Live Coding\n14:30 现场演示原型搭建。\n\n## 互动环节\n15:15 开展前后排结对讨论（适配固定排椅）。\n',
            },
            {
              fileId: welcomeFileId,
              action: 'replace',
              content: '# 嘉宾欢迎函\n\n欢迎参加本次 AI 产品沙龙，期待与您围桌交流。\n',
            },
          ],
          selfChecks: [{ fileId: welcomeFileId, status: 'warning', note: '欢迎函仍提及围桌交流' }],
        });
      }
      if (callCount === 2) {
        // Call 2: Semantic audit flags guest-welcome.md
        return makeOpenAiJsonResponse({
          summary: '检出 guest-welcome.md 仍含围桌交流',
          findings: [
            {
              fileId: welcomeFileId,
              status: 'contradiction',
              explanation: '欢迎函中的围桌交流与固定排椅不一致',
              excerpt: '期待与您围桌交流',
            },
          ],
        });
      }
      if (callCount === 3) {
        // Call 3: Repair aligns guest-welcome.md to fixed seating
        return makeOpenAiJsonResponse({
          summary: '已返修 guest-welcome.md 对齐固定排椅',
          files: [
            { fileId: planFileId, action: 'keep' },
            {
              fileId: welcomeFileId,
              action: 'replace',
              content:
                '# 嘉宾欢迎函\n\n欢迎莅临本次 AI 产品沙龙！现场提供固定排椅，我们将安排前后排结对交流。\n',
            },
          ],
          selfChecks: [{ fileId: welcomeFileId, status: 'ok', note: '已对齐固定排椅' }],
        });
      }
      // Call 4: Final re-audit clean
      return makeOpenAiJsonResponse({
        summary: '复审通过，无残留矛盾',
        findings: [],
      });
    };

    const secretStore = new InMemoryStewardSecretStore();
    const steward = new StewardHostService({
      stateDir: fx.stateDir,
      secretStore,
      multiNodeMerge: fx.orchestrator,
      explorationSlots: fx.slotManager,
      humanDecisionStore: fx.decisions,
      resolveGrant: (gid) => (gid === fx.grant.id ? fx.grant : null),
      getGrantGeneration: () => fx.grantGeneration,
      getVmState: () => fx.vmState,
      getFloorSnapshot: () => fx.floor,
      isRecoveryRequired: () => fx.recoveryRequired,
      fetchImpl: mockFetch,
      now: fx.now,
    });

    // Configure non-loopback HTTPS provider WITHOUT external consent initially
    steward.updatePolicy({
      enableConsistencyAudit: true,
      maxModelCallsPerRun: 4,
      llmProvider: {
        kind: 'openai_compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        externalDataConsentGranted: false,
      },
    });
    await steward.setApiKey(API_KEY_SECRET);

    const plan = await fx.orchestrator.planMultiNodeMerge({
      taskId: 'task-salon-channel-a',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [branchA.nodeId, branchB.nodeId],
      mergeMode: 'agent_semantic',
      instruction: '保留 A 现场编程，场地采用固定排椅并前后排结对交流，预算不涨',
    });

    // 3a. Verify outbound manifest exclusions & external consent fail-closed gate
    const manifest = steward.buildOutboundManifest(plan.mergeId, ['private-memo.md']);
    assert.equal(manifest.isLoopbackEndpoint, false);
    assert.equal(manifest.requiresExternalConsent, true);
    assert.equal(manifest.externalConsentGranted, false);

    const byRel = new Map(manifest.files.map((f) => [f.relativePath, f]));
    assert.equal(byRel.get('.env')?.included, false);
    assert.equal(byRel.get('.env')?.excludedReason, 'sensitive_filename');
    assert.equal(byRel.get('banner.png')?.included, false);
    assert.equal(byRel.get('banner.png')?.excludedReason, 'binary_file');
    assert.equal(byRel.get('huge-notes.md')?.included, false);
    assert.equal(byRel.get('huge-notes.md')?.excludedReason, 'oversized_gt_32kib');
    assert.equal(byRel.get('private-memo.md')?.included, false);
    assert.equal(byRel.get('private-memo.md')?.excludedReason, 'user_unchecked');

    planFileId = byRel.get('plan.md')!.fileId;
    welcomeFileId = byRel.get('guest-welcome.md')!.fileId;
    assert.equal(byRel.get('plan.md')?.included, true);
    assert.equal(byRel.get('guest-welcome.md')?.included, true);

    // Without external consent -> MUST fail closed with 0 fetch calls!
    await assert.rejects(
      () =>
        steward.runChannelAFusion({
          mergeId: plan.mergeId,
          userExcludedPaths: ['private-memo.md'],
          externalConsentConfirmed: false,
        }),
      (err: unknown) =>
        err instanceof Error &&
        ((err as { code?: string }).code === 'EXTERNAL_CONSENT_REQUIRED' ||
          /consent|隐私同意/i.test(err.message)),
    );
    assert.equal(callCount, 0, 'Zero network calls allowed when external consent is missing');

    // 3b. Run Channel A fusion with explicit consent -> auto-freeze candidate + single-use approvalToken!
    const runOut = await steward.runChannelAFusion({
      mergeId: plan.mergeId,
      userExcludedPaths: ['private-memo.md'],
      externalConsentConfirmed: true,
    });
    assert.equal(runOut.run.status, 'ready_for_confirm');
    assert.ok(runOut.run.callCount >= 2 && runOut.run.callCount <= 4);
    assert.ok(runOut.slot.approvalToken && runOut.slot.approvalToken.length >= 8);

    // Verify EVERY outbound fetch body leaked ZERO excluded content and ZERO plaintext API key!
    assert.ok(capturedBodies.length >= 2);
    for (const body of capturedBodies) {
      assert.equal(body.includes(ENV_SECRET), false, '.env content MUST NEVER appear in LLM request body');
      assert.equal(
        body.includes(OVERSIZED_MARKER),
        false,
        '>32 KiB file content MUST NEVER appear in LLM request body',
      );
      assert.equal(
        body.includes(USER_UNCHECKED_MARKER),
        false,
        'User-unchecked file MUST NEVER appear in any fusion/audit/repair request body',
      );
      assert.equal(body.includes(API_KEY_SECRET), false, 'API key MUST NEVER appear in request body');
    }

    // Verify persisted Steward files & public snapshot leak ZERO plaintext API key and ZERO host paths!
    for (const fname of ['steward-config.json', 'steward-audit.jsonl', 'steward-runs.json']) {
      const fpath = path.join(fx.stateDir, fname);
      assert.equal(fs.existsSync(fpath), true, `Expected persisted ${fname}`);
      const raw = fs.readFileSync(fpath, 'utf8');
      assert.equal(raw.includes(API_KEY_SECRET), false, `${fname} MUST NOT leak plaintext API key`);
      assert.equal(raw.includes(fx.workspaceDir), false, `${fname} MUST NOT leak workspace hostPath`);
      assert.equal(raw.includes(fx.stagingDir), false, `${fname} MUST NOT leak stagingDir hostPath`);
    }
    const pubSnapJson = JSON.stringify(steward.getPublicSnapshot(plan.mergeId));
    assert.equal(pubSnapJson.includes(API_KEY_SECRET), false);
    assert.equal(pubSnapJson.includes(fx.workspaceDir), false);
    assert.equal(pubSnapJson.includes(fx.stagingDir), false);

    // Live workspace MUST STILL be 100% UNTOUCHED before human confirmation!
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'plan.md'), 'utf8'), livePlanBefore);
    assert.equal(
      fs.readFileSync(path.join(fx.workspaceDir, 'guest-welcome.md'), 'utf8'),
      liveWelcomeBefore,
    );

    // Human explicitly confirms with single-use approvalToken -> atomic commit + true multi-parent DAG node!
    const committed = await fx.orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: runOut.slot.approvalToken,
      label: '通道 A 沙龙融合终版',
    });
    assert.equal(committed.status, 'committed');
    assert.equal(committed.readbackVerified, true);
    assert.deepEqual(committed.mergeParentNodeIds, [branchA.nodeId, branchB.nodeId]);
    assert.ok(
      fs.readFileSync(path.join(fx.workspaceDir, 'plan.md'), 'utf8').includes('前后排结对讨论'),
    );
    assert.ok(
      fs
        .readFileSync(path.join(fx.workspaceDir, 'guest-welcome.md'), 'utf8')
        .includes('前后排结对交流'),
    );

    const mergeNode = fx.tree.getNode(committed.committedNodeId!)!;
    assert.equal(mergeNode.nodeRole, 'merge_commit');
    assert.equal(mergeNode.humanVerified, true);
    assert.deepEqual(mergeNode.mergeParentNodeIds, [branchA.nodeId, branchB.nodeId]);
    assert.equal(fx.tree.getBranch(branchA.branchId)?.headNodeId, branchA.nodeId);
    assert.equal(fx.tree.getBranch(branchB.branchId)?.headNodeId, branchB.nodeId);

    // 3c. Mid-flight `abortActiveRuns('human_takeover')` aborts via AbortSignal with ZERO live modifications!
    const planDigestAfterCommit = sha256File(path.join(fx.workspaceDir, 'plan.md'));
    let signalAborted = false;
    let resolveFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((r) => {
      resolveFetchStarted = r;
    });

    const slowAbortFetch: typeof fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        resolveFetchStarted();
        if (init?.signal?.aborted) {
          signalAborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        init?.signal?.addEventListener(
          'abort',
          () => {
            signalAborted = true;
            reject(new DOMException('Aborted by human_takeover', 'AbortError'));
          },
          { once: true },
        );
      });

    const stewardAbort = new StewardHostService({
      stateDir: fx.stateDir,
      secretStore,
      multiNodeMerge: fx.orchestrator,
      explorationSlots: fx.slotManager,
      humanDecisionStore: fx.decisions,
      resolveGrant: (gid) => (gid === fx.grant.id ? fx.grant : null),
      getGrantGeneration: () => fx.grantGeneration,
      getVmState: () => fx.vmState,
      getFloorSnapshot: () => fx.floor,
      isRecoveryRequired: () => fx.recoveryRequired,
      fetchImpl: slowAbortFetch,
      now: fx.now,
    });

    const plan2 = await fx.orchestrator.planMultiNodeMerge({
      taskId: 'task-salon-abort',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [branchA.nodeId, branchB.nodeId],
      mergeMode: 'agent_semantic',
      instruction: '测试接管即时中止通道 A',
    });

    const inFlightPromise = stewardAbort.runChannelAFusion({
      mergeId: plan2.mergeId,
      userExcludedPaths: ['private-memo.md'],
      externalConsentConfirmed: true,
    });
    await fetchStarted;
    const cancelled = stewardAbort.abortActiveRuns('human_takeover');
    assert.equal(cancelled.cancelledRunIds.length, 1);

    await assert.rejects(() => inFlightPromise);
    assert.equal(signalAborted, true, 'AbortSignal MUST fire immediately on abortActiveRuns');
    const abortedRun = stewardAbort.kernel.getRun(cancelled.cancelledRunIds[0]!);
    assert.equal(abortedRun?.status, 'cancelled');
    assert.equal(sha256File(path.join(fx.workspaceDir, 'plan.md')), planDigestAfterCommit);
  });
});

// ===========================================================================
// 4. Stage 8A Security, Preload, UI & Global Redlines Regression Audit
// ===========================================================================

describe('Stage 8A Scenario 4 — Security, UI, Preload & Global Redlines Audit', () => {
  it('enforces 15 MCP tools, 26 Guest RPCs, 5-button Glass topbar, Stage 8A UI/preload hooks, strict CSP, zero unsafe DOM/personal paths, dist/ui parity, and untouched bin/*', () => {
    // 1. External Host MCP & Guest RPC surface lock
    assert.equal(M1_MCP_TOOLS.length, 15);
    assert.equal(new Set(M1_MCP_TOOLS).size, 15);
    assert.equal(GUEST_CALL_METHODS.length, 26);
    assert.equal(new Set(GUEST_CALL_METHODS).size, 26);

    // 2. Formal packages/macos-vm/bin/* untouched
    const dirtyBin = execFileSync(
      'git',
      ['status', '--porcelain', '--', 'packages/macos-vm/bin'],
      { cwd: repoRoot, encoding: 'utf8' },
    ).trim();
    assert.equal(dirtyBin, '', `Formal packages/macos-vm/bin/* MUST remain untouched:\n${dirtyBin}`);

    // 3. UI safety, strict CSP, exact 5 Glass topbar buttons, Stage 8A DOM & preload hooks, dist/ui === src/ui
    for (const fileName of fs.readdirSync(uiDir)) {
      const srcPath = path.join(uiDir, fileName);
      if (!fs.statSync(srcPath).isFile()) continue;
      const content = fs.readFileSync(srcPath, 'utf8');
      if (fileName.endsWith('.js')) {
        assert.doesNotMatch(
          content,
          /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/,
          `${fileName} MUST NOT use unsafe HTML injection`,
        );
        assert.doesNotMatch(content, /\bwindow\.blur\s*\(/, `${fileName} MUST NOT call window.blur()`);
        assert.doesNotMatch(
          content,
          /\bwindow\.confirm\s*\(/,
          `${fileName} MUST NOT call window.confirm()`,
        );
      }
      if (fileName.endsWith('.html')) {
        assert.match(content, /Content-Security-Policy/i, `${fileName} MUST declare strict CSP`);
      }
      const distPath = path.join(distUiDir, fileName);
      assert.ok(fs.existsSync(distPath), `Missing built dist/ui/${fileName}`);
      assert.equal(
        sha256File(srcPath),
        sha256File(distPath),
        `dist/ui/${fileName} MUST match src/ui/${fileName} byte-for-byte`,
      );
    }

    const glassHtml = fs.readFileSync(path.join(uiDir, 'glass.html'), 'utf8');
    const glassJs = fs.readFileSync(path.join(uiDir, 'glass.js'), 'utf8');
    const preloadSrc = fs.readFileSync(
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'preload', 'glass-preload.cts'),
      'utf8',
    );

    const actionsMatch = glassHtml.match(/<div class="macos-tb-actions">([\s\S]*?)<\/div>/);
    assert.ok(actionsMatch);
    const topbarButtons = [...actionsMatch[1]!.matchAll(/<button[^>]*\bid="([^"]+)"/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(topbarButtons, [
      'btn-macos-process-tree',
      'btn-macos-spatial-steer',
      'btn-macos-more',
      'btn-vm-takeover',
      'btn-vm-handoff',
    ]);

    for (const domId of [
      'btn-tree-steward',
      'tree-steward-drawer',
      'tree-merge-impact-box',
      'tree-merge-revision-input',
    ]) {
      assert.ok(glassHtml.includes(`id="${domId}"`), `Missing Stage 8A element #${domId} in glass.html`);
    }

    for (const apiName of [
      'vmStewardUpdatePolicy',
      'vmStewardSetApiKey',
      'vmStewardDeleteApiKey',
      'vmStewardAuthorizeTaskScope',
      'vmStewardRevokeTaskScope',
      'vmStewardAnalyzeImpact',
      'vmStewardApplyRevision',
      'vmStewardBuildOutboundManifest',
      'vmStewardRunChannelAFusion',
      'vmStewardCancelRun',
    ]) {
      assert.ok(preloadSrc.includes(apiName), `Missing ${apiName} in glass-preload.cts`);
      assert.ok(glassJs.includes(apiName), `Missing ${apiName} wiring in glass.js`);
    }

    // 4. Zero personal host username paths across all Stage 8A source & test files
    const currentUser = os.userInfo().username;
    const escapedUser = currentUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const personalPathRe = new RegExp(`(?:/Users/|\\\\\\\\Users\\\\\\\\)${escapedUser}\\b`, 'i');

    const stage8aFiles = [
      path.join(repoRoot, 'packages', 'protocol', 'src', 'steward.ts'),
      path.join(repoRoot, 'packages', 'core', 'src', 'tree-steward.ts'),
      path.join(repoRoot, 'packages', 'core', 'src', 'decision-impact.ts'),
      path.join(repoRoot, 'packages', 'core', 'src', 'steward-channel-a.ts'),
      path.join(repoRoot, 'packages', 'core', 'test', 'tree-steward.test.ts'),
      path.join(repoRoot, 'packages', 'core', 'test', 'decision-impact.test.ts'),
      path.join(repoRoot, 'packages', 'core', 'test', 'steward-channel-a.test.ts'),
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'steward-host-service.ts'),
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'vm-manager.ts'),
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'seat-manager.ts'),
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'preload', 'glass-preload.cts'),
      path.join(repoRoot, 'apps', 'batonpass', 'test', 'stage8a-steward-e2e.test.ts'),
      ...fs
        .readdirSync(uiDir)
        .filter((f) => /\.(?:html|css|js)$/.test(f))
        .map((f) => path.join(uiDir, f)),
    ];
    for (const filePath of stage8aFiles) {
      assert.ok(fs.existsSync(filePath), `Expected Stage 8A file to exist: ${filePath}`);
      const src = fs.readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        personalPathRe,
        `${path.relative(repoRoot, filePath)} leaked personal username path`,
      );
    }
  });
});
