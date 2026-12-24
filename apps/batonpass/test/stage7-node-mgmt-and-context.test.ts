/**
 * Stage 7.1 Acceptance & Regression Test Suite:
 * 1. ProcessTreeStore Node Management (`updateNodeMetadata`, `deleteNode`, `pruneBranch`,
 *    `cleanupRedundantBootBaselines`) — DAG reparenting, `mergeParentNodeIds` replacement,
 *    fail-closed guards (live head / active slot / only node / live branch), sidecar thumbnail
 *    cleanup, and persistence across reload.
 * 2. `bp.context` Autonomous Exploration Summary Injection (`enabled=true`, `enabled=false`,
 *    active slot list & markdown summary, strict Codex P0-2 blinding under `Human` / `Paused`).
 * 3. Stage 7.1 Frontend UI, Security, CSP, 5-Button Glass Topbar & `dist/ui === src/ui` Audit.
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
  BatonAskManager,
  BatonRelayStore,
  DesiredMountTable,
  ExplorationSlotManager,
  HumanDecisionStore,
  M1_MCP_TOOLS,
  MAIN_BRANCH_ID,
  ProcessTreeError,
  ProcessTreeStore,
} from '@batonpass/core';
import {
  GUEST_CALL_METHODS,
  type AgentSessionIdentity,
  type BpContextPayload,
  type SharedFolderGrant,
  type VmLifecycleState,
  type VmTimelineCheckpoint,
} from '@batonpass/protocol';
import { VmAgentController } from '../src/main/vm-agent-controller.js';
import { VmGuestCallRouter } from '../src/main/vm-guest-call-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const uiDir = path.join(repoRoot, 'apps', 'batonpass', 'src', 'ui');
const distUiDir = path.join(repoRoot, 'apps', 'batonpass', 'dist', 'ui');

const MINIMAL_JPEG_B64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9,
]).toString('base64');

const tmpDirsToClean: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirsToClean.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirsToClean.length > 0) {
    const dir = tmpDirsToClean.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

function makeCheckpoint(opts: {
  seq: number;
  label: string;
  trigger?: VmTimelineCheckpoint['trigger'];
  changedFileCount?: number;
  snapshotId?: string;
  thumbnailBase64?: string;
  timestamp?: number;
}): VmTimelineCheckpoint {
  const snapId = opts.snapshotId ?? `snap_${opts.seq}_${crypto.randomBytes(3).toString('hex')}`;
  return {
    checkpointId: `cp_${opts.seq}_${crypto.randomBytes(3).toString('hex')}`,
    seq: opts.seq,
    timestamp: opts.timestamp ?? 1_766_000_000_000 + opts.seq * 1000,
    label: opts.label,
    trigger: opts.trigger ?? 'manual',
    sharedFolderSnapshots: [
      {
        grantId: 'grant-main',
        mountName: 'workspace',
        guestPath: '/Volumes/My Shared Files/workspace',
        snapshotId: snapId,
        fileCount: 2,
        method: 'copy_fallback',
      },
    ],
    changedFileCount: opts.changedFileCount ?? 1,
    ...(opts.thumbnailBase64 ? { thumbnailBase64: opts.thumbnailBase64 } : {}),
  };
}

// ===========================================================================
// 1. ProcessTreeStore Stage 7.1 Node Management, Safe DAG Delete & Cleanup
// ===========================================================================

describe('Stage 7.1 ProcessTreeStore Node Management & Safe DAG Maintenance', () => {
  it('updates node metadata (label/note sanitization, empty note clear, coreEventSummary sync) and persists atomically', () => {
    const root = makeTempDir('bp-s71-update-meta-');
    const storePath = path.join(root, 'process-tree.json');
    const store = new ProcessTreeStore({ storePath });

    const n1 = store.recordSealedCheckpoint(makeCheckpoint({ seq: 1, label: '初始基线' }), {
      branchId: MAIN_BRANCH_ID,
    });
    const bm = store.recordBookmark({
      label: '原书签标题',
      note: '原备注',
      branchId: MAIN_BRANCH_ID,
    });

    // Reject blank label
    assert.throws(
      () => store.updateNodeMetadata(bm.nodeId, { label: '   ' }),
      (err: unknown) => err instanceof ProcessTreeError && err.code === 'INVALID_OPERATION',
    );

    // Update label (clamped to <= 80 chars) & note (<= 240 chars)
    const longLabel = '新标题_'.repeat(30);
    const updated = store.updateNodeMetadata(bm.nodeId, {
      label: longLabel,
      note: '人工补充说明：已核对首站时间',
    });
    assert.ok(updated.label.length > 0 && updated.label.length <= 80);
    assert.equal(updated.note, '人工补充说明：已核对首站时间');
    assert.ok(
      updated.coreEventSummary?.includes('人工补充说明') ||
        updated.coreEventSummary?.includes(updated.label),
      'Bookmark coreEventSummary should stay synchronized with updated label/note',
    );

    // Clear note using empty string
    const cleared = store.updateNodeMetadata(bm.nodeId, {
      label: '已确认节点',
      note: '',
    });
    assert.equal(cleared.label, '已确认节点');
    assert.equal(cleared.note, undefined);

    // Verify reload persistence
    const reloaded = new ProcessTreeStore({ storePath });
    assert.equal(reloaded.getNode(n1.nodeId)?.label, '初始基线');
    assert.equal(reloaded.getNode(bm.nodeId)?.label, '已确认节点');
    assert.equal(reloaded.getNode(bm.nodeId)?.note, undefined);
  });

  it('safely deletes non-head nodes with DAG reparenting, mergeParentNodeIds replacement, sidecar thumbnail deletion, and fail-closed guards', () => {
    const root = makeTempDir('bp-s71-delete-node-');
    const storePath = path.join(root, 'process-tree.json');
    const store = new ProcessTreeStore({ storePath });

    // Only 1 node on live branch -> MUST block BOTH CANNOT_DELETE_LIVE_HEAD and cannot empty live branch
    const nRoot = store.recordSealedCheckpoint(
      makeCheckpoint({ seq: 1, label: 'Root', trigger: 'baseline', changedFileCount: 0 }),
      { branchId: MAIN_BRANCH_ID },
    );
    assert.throws(
      () => store.deleteNode(nRoot.nodeId),
      (err: unknown) => err instanceof ProcessTreeError && err.code === 'CANNOT_DELETE_LIVE_HEAD',
    );

    // Build DAG:
    // main: nRoot -> nMid (with sidecar JPEG thumbnail) -> nTip (liveHead)
    // branchA (forked from nRoot): aRoot -> aMid (with sidecar JPEG thumbnail) -> aLeaf
    // merge node on main: merges [aMid, ...] or we create a merge node pointing to aMid + nTip!
    const nMid = store.recordSealedCheckpoint(
      makeCheckpoint({
        seq: 2,
        label: 'Main Mid',
        thumbnailBase64: MINIMAL_JPEG_B64,
      }),
      { branchId: MAIN_BRANCH_ID },
    );
    const nAfterMid = store.recordSealedCheckpoint(
      makeCheckpoint({ seq: 3, label: 'Main After Mid' }),
      { branchId: MAIN_BRANCH_ID },
    );

    // Verify sidecar thumbnail exists on disk for nMid
    const nMidThumbPath = path.join(store.getThumbsDir(), `${nMid.nodeId}.jpg`);
    assert.equal(fs.existsSync(nMidThumbPath), true, 'Expected sidecar thumbnail for nMid');

    // Fork branchA from nRoot with two sealed nodes aRoot -> aMid -> aLeaf
    const brA = store.recordExploreSlotBranch({
      baseNodeId: nRoot.nodeId,
      label: '分支 A',
      premise: '探索方案 A',
      exploreMode: 'directory_slot',
    });
    const aMid = store.recordSealedCheckpoint(
      makeCheckpoint({
        seq: 4,
        label: 'A Mid',
        thumbnailBase64: MINIMAL_JPEG_B64,
      }),
      { branchId: brA.branch.branchId },
    );
    const aLeaf = store.recordSealedCheckpoint(
      makeCheckpoint({ seq: 5, label: 'A Leaf' }),
      { branchId: brA.branch.branchId },
    );
    const aMidThumbPath = path.join(store.getThumbsDir(), `${aMid.nodeId}.jpg`);
    assert.equal(fs.existsSync(aMidThumbPath), true);

    // Record a DAG merge node on main whose mergeParentNodeIds references `aMid` (plus nAfterMid)
    const mergeNode = store.recordMergeNode({
      targetBranchId: MAIN_BRANCH_ID,
      mergeParentNodeIds: [aMid.nodeId],
      label: '合并 A Mid',
      checkpoint: makeCheckpoint({ seq: 6, label: '合并 A Mid' }),
    });
    assert.equal(store.getPositions().liveHeadNodeId, mergeNode.nodeId);

    // Guard 1: deleting current liveHeadNodeId MUST fail with CANNOT_DELETE_LIVE_HEAD
    assert.throws(
      () => store.deleteNode(mergeNode.nodeId),
      (err: unknown) => err instanceof ProcessTreeError && err.code === 'CANNOT_DELETE_LIVE_HEAD',
    );

    // Guard 2: deleting a node referenced by an active exploration/merge slot MUST fail with NODE_REFERENCED_BY_ACTIVE_SLOT
    assert.throws(
      () => store.deleteNode(nMid.nodeId, { protectedNodeIds: [nMid.nodeId] }),
      (err: unknown) =>
        err instanceof ProcessTreeError && err.code === 'NODE_REFERENCED_BY_ACTIVE_SLOT',
    );
    // Sidecar thumbnail MUST remain intact after rejected delete!
    assert.equal(fs.existsSync(nMidThumbPath), true);

    // Delete `nMid` -> `nAfterMid` MUST reparent to `nRoot`, and `nMid` sidecar thumbnail MUST be deleted!
    const delMid = store.deleteNode(nMid.nodeId);
    assert.equal(delMid.deletedNodeId, nMid.nodeId);
    assert.ok(delMid.reparentedChildIds.includes(nAfterMid.nodeId));
    assert.equal(store.getNode(nMid.nodeId), null);
    assert.equal(store.getNode(nAfterMid.nodeId)?.parentNodeId, nRoot.nodeId);
    assert.equal(fs.existsSync(nMidThumbPath), false, 'Deleted node sidecar thumbnail MUST be removed');

    // Delete `aMid` -> `aLeaf` reparents to `brA.rootNode.nodeId` AND `mergeNode.mergeParentNodeIds`
    // MUST replace `aMid.nodeId` with `brA.rootNode.nodeId`!
    const delAMid = store.deleteNode(aMid.nodeId);
    assert.equal(delAMid.deletedNodeId, aMid.nodeId);
    assert.equal(store.getNode(aLeaf.nodeId)?.parentNodeId, brA.rootNode.nodeId);
    const updatedMerge = store.getNode(mergeNode.nodeId)!;
    assert.ok(
      updatedMerge.mergeParentNodeIds?.includes(brA.rootNode.nodeId),
      `mergeParentNodeIds should replace deleted aMid with its parent (${brA.rootNode.nodeId})`,
    );
    assert.ok(!updatedMerge.mergeParentNodeIds?.includes(aMid.nodeId));
    assert.equal(fs.existsSync(aMidThumbPath), false);

    // Verify reload consistency
    const reloaded = new ProcessTreeStore({ storePath });
    assert.equal(reloaded.getNode(nMid.nodeId), null);
    assert.equal(reloaded.getNode(aMid.nodeId), null);
    assert.equal(reloaded.getNode(nAfterMid.nodeId)?.parentNodeId, nRoot.nodeId);
    assert.ok(reloaded.getNode(mergeNode.nodeId)?.mergeParentNodeIds?.includes(brA.rootNode.nodeId));
  });

  it('prunes inactive branches safely while blocking live branch & active-slot branches, reparenting downstream refs and cleaning thumbnails', () => {
    const root = makeTempDir('bp-s71-prune-branch-');
    const storePath = path.join(root, 'process-tree.json');
    const store = new ProcessTreeStore({ storePath });

    const base = store.recordSealedCheckpoint(
      makeCheckpoint({ seq: 1, label: 'Base', trigger: 'baseline', changedFileCount: 0 }),
      { branchId: MAIN_BRANCH_ID },
    );

    const brDiscard = store.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: '废弃方案 B',
      premise: '准备剪除的实验分支',
      exploreMode: 'directory_slot',
    });
    const bChild = store.recordSealedCheckpoint(
      makeCheckpoint({
        seq: 2,
        label: 'B Step 1',
        thumbnailBase64: MINIMAL_JPEG_B64,
      }),
      { branchId: brDiscard.branch.branchId },
    );
    const bThumbPath = path.join(store.getThumbsDir(), `${bChild.nodeId}.jpg`);
    assert.equal(fs.existsSync(bThumbPath), true);

    // Downstream child branch C forked from bChild -> pruning B should safely reparent C to `base.nodeId`
    const brChildC = store.recordExploreSlotBranch({
      baseNodeId: bChild.nodeId,
      label: '下游分支 C',
      premise: '从 B 派生的保留分支',
      exploreMode: 'directory_slot',
    });

    // Guard 1: cannot prune live/main branch
    assert.throws(
      () => store.pruneBranch(MAIN_BRANCH_ID),
      (err: unknown) => err instanceof ProcessTreeError && err.code === 'CANNOT_PRUNE_LIVE_BRANCH',
    );

    // Guard 2: cannot prune branch with active exploration/merge slot (via protectedBranchIds or protectedNodeIds)
    assert.throws(
      () =>
        store.pruneBranch(brDiscard.branch.branchId, {
          protectedBranchIds: [brDiscard.branch.branchId],
        }),
      (err: unknown) => err instanceof ProcessTreeError && err.code === 'BRANCH_HAS_ACTIVE_SLOT',
    );
    assert.throws(
      () =>
        store.pruneBranch(brDiscard.branch.branchId, {
          protectedNodeIds: [bChild.nodeId],
        }),
      (err: unknown) => err instanceof ProcessTreeError && err.code === 'BRANCH_HAS_ACTIVE_SLOT',
    );

    // Prune `brDiscard`
    const pruned = store.pruneBranch(brDiscard.branch.branchId);
    assert.equal(pruned.prunedBranchId, brDiscard.branch.branchId);
    assert.ok(pruned.deletedNodeIds.includes(brDiscard.rootNode.nodeId));
    assert.ok(pruned.deletedNodeIds.includes(bChild.nodeId));
    assert.equal(store.getBranch(brDiscard.branch.branchId), null);
    assert.equal(store.getNode(bChild.nodeId), null);
    assert.equal(fs.existsSync(bThumbPath), false, 'Pruned branch thumbnails MUST be cleaned up');

    // Downstream branch C MUST remain intact and safely reparented to `base.nodeId`
    const cRootAfter = store.getNode(brChildC.rootNode.nodeId);
    assert.ok(cRootAfter);
    assert.equal(cRootAfter.parentNodeId, base.nodeId);
    assert.equal(store.getBranch(brChildC.branch.branchId)?.forkedFromNodeId, base.nodeId);
  });

  it('cleans up redundant zero-change boot baselines while preserving liveHead, starred, protected, and latest branch baselines', () => {
    const root = makeTempDir('bp-s71-cleanup-baselines-');
    const storePath = path.join(root, 'process-tree.json');
    const store = new ProcessTreeStore({ storePath });

    // Create 4 zero-change boot baselines + 1 real work checkpoint on main:
    // b1: redundant (should delete + remove thumb)
    // b2: starred (MUST KEEP!)
    // b3: protected by active slot (MUST KEEP!)
    // b4: latest baseline on main (MUST KEEP!)
    // work1: liveHead (trigger='manual', MUST KEEP!)
    const b1 = store.recordSealedCheckpoint(
      makeCheckpoint({
        seq: 1,
        label: 'VM 启动基线 #1',
        trigger: 'baseline',
        changedFileCount: 0,
        thumbnailBase64: MINIMAL_JPEG_B64,
      }),
      { branchId: MAIN_BRANCH_ID },
    );
    const b2Starred = store.recordSealedCheckpoint(
      makeCheckpoint({
        seq: 2,
        label: 'VM 启动基线 #2 (星标)',
        trigger: 'baseline',
        changedFileCount: 0,
      }),
      { branchId: MAIN_BRANCH_ID },
    );
    store.toggleStar(b2Starred.nodeId);

    const b3Protected = store.recordSealedCheckpoint(
      makeCheckpoint({
        seq: 3,
        label: 'VM 启动基线 #3 (受保护)',
        trigger: 'baseline',
        changedFileCount: 0,
      }),
      { branchId: MAIN_BRANCH_ID },
    );

    const b4Latest = store.recordSealedCheckpoint(
      makeCheckpoint({
        seq: 4,
        label: 'VM 启动基线 #4 (最新)',
        trigger: 'baseline',
        changedFileCount: 0,
      }),
      { branchId: MAIN_BRANCH_ID },
    );

    const work1 = store.recordSealedCheckpoint(
      makeCheckpoint({
        seq: 5,
        label: '真实工作节点',
        trigger: 'manual',
        changedFileCount: 3,
      }),
      { branchId: MAIN_BRANCH_ID },
    );

    const b1ThumbPath = path.join(store.getThumbsDir(), `${b1.nodeId}.jpg`);
    assert.equal(fs.existsSync(b1ThumbPath), true);

    const res = store.cleanupRedundantBootBaselines({
      protectedNodeIds: [b3Protected.nodeId],
    });

    assert.deepEqual(res.deletedNodeIds, [b1.nodeId]);
    assert.equal(store.getNode(b1.nodeId), null);
    assert.equal(fs.existsSync(b1ThumbPath), false);

    // Verify all protected/starred/latest/work nodes survived intact!
    assert.ok(store.getNode(b2Starred.nodeId), 'Starred baseline MUST be preserved');
    assert.ok(store.getNode(b3Protected.nodeId), 'Protected baseline MUST be preserved');
    assert.ok(store.getNode(b4Latest.nodeId), 'Latest branch baseline MUST be preserved');
    assert.ok(store.getNode(work1.nodeId), 'Live head work node MUST be preserved');
    assert.equal(store.getPositions().liveHeadNodeId, work1.nodeId);

    // Calling cleanup a second time MUST be an idempotent no-op
    const res2 = store.cleanupRedundantBootBaselines({
      protectedNodeIds: [b3Protected.nodeId],
    });
    assert.deepEqual(res2.deletedNodeIds, []);
  });
});

// ===========================================================================
// 2. `bp.context` Autonomous Exploration Status Injection & Codex P0-2 Blinding
// ===========================================================================

describe('Stage 7.1 bp.context Exploration Summary Injection & P0-2 Blinding', () => {
  it('injects OFF / ENABLED exploration summary + active slots with zero host-path leakage, and strictly blinds under Human / mid-flight takeover / Paused', async () => {
    const root = makeTempDir('bp-s71-bp-context-');
    const homeDir = path.join(root, 'home');
    const batonDir = path.join(homeDir, '.batonpass');
    const workspaceDir = path.join(homeDir, 'Workspaces', 'ctx-project');
    const snapshotsDir = path.join(batonDir, 'snapshots');
    const slotsDir = path.join(batonDir, 'exploration-slots');

    fs.mkdirSync(workspaceDir, { recursive: true });
    for (const priv of [batonDir, snapshotsDir, slotsDir]) {
      fs.mkdirSync(priv, { recursive: true, mode: 0o700 });
      fs.chmodSync(priv, 0o700);
    }
    fs.writeFileSync(path.join(workspaceDir, 'notes.md'), '# Context Test\n', 'utf8');

    let clock = 1_766_500_000_000;
    const now = () => {
      clock += 200;
      return clock;
    };

    const grant: SharedFolderGrant = {
      id: 'grant-ctx-main',
      hostPath: workspaceDir,
      mountName: 'ctx-project',
      mode: 'rw',
      enabled: true,
      addedAt: now(),
    };

    const tree = new ProcessTreeStore({
      storePath: path.join(batonDir, 'process-tree.json'),
      now,
    });
    const timeMachine = new ApfsFolderTimeMachine({
      snapshotsDir,
      homeDir,
      maxSnapshotsPerGrant: 16,
      cloneBinaryPath: '/nonexistent/force-node-copy',
    });
    const mountTable = new DesiredMountTable({
      homeDir,
      protectedRoots: [slotsDir, snapshotsDir],
      initialGrantGeneration: 1,
      now,
    });
    mountTable.upsertUserShare(
      { mountName: grant.mountName, hostPath: grant.hostPath, readOnly: false, grantId: grant.id },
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

    const snap = await timeMachine.createSnapshot(grant, 'ctx base');
    const baseNode = tree.recordSealedCheckpoint(
      makeCheckpoint({ seq: 1, label: '上下文基线', snapshotId: snap.snapshotId }),
      { branchId: MAIN_BRANCH_ID },
    );

    let vmState: VmLifecycleState = 'running';
    let listSlotsCalls = 0;
    let onListSlotsHook: (() => Promise<void> | void) | null = null;

    const controller = new VmAgentController({
      principalId: 'stage71-ctx-test',
      holdTimeoutMs: 5_000,
      ghostPreviewMs: 10,
      getVmState: () => vmState,
      getEnabledFolders: () => [grant],
      getFolderChanges: () => [],
      callGuest: async () => ({ ok: true }),
      onHoldCreated: () => {},
      onHoldResolved: () => {},
    });
    controller.onVmStartedFresh();
    controller.handleGuestAgentEvent({
      connected: true,
      permissions: { accessibility: true, screenRecording: true },
      displaySize: { width: 1440, height: 900, scale: 2 },
    });

    const dshAgent: AgentSessionIdentity = {
      agentId: 'dsh-ctx-1',
      harness: 'dsh',
      label: 'dsh explorer',
    };

    const router = new VmGuestCallRouter({
      agentController: controller,
      askManager: new BatonAskManager({ now }),
      relayStore: new BatonRelayStore({ storePath: path.join(batonDir, 'relays.json'), now }),
      humanDecisionStore: new HumanDecisionStore({
        storePath: path.join(batonDir, 'decisions.json'),
        now,
      }),
      getVmState: () => vmState,
      getProcessTreeSnapshot: () => tree.toSanitizedState(),
      isRecoveryRequired: () => false,
      onRequestTakeover: () => {},
      captureMilestone: async ({ label }) => ({
        nodeId: baseNode.nodeId,
        branchId: MAIN_BRANCH_ID,
        kind: 'sealed',
        label,
        seq: 2,
        timestamp: now(),
        changedFileCount: 0,
      }),
      now,
      explorationHandlers: {
        forkExplore: async () => {
          throw new Error('unused');
        },
        listSlots: async (filter) => {
          listSlotsCalls += 1;
          if (onListSlotsHook) {
            await onListSlotsHook();
          }
          return {
            slots: slotManager.listSlots({ includeInactive: filter?.includeReleased === true }),
            policy: slotManager.getPolicy(),
          };
        },
        compareNodes: async () => ({}),
        proposeMerge: async () => ({ status: 'planned', requiresHumanConfirmation: true }),
        getMergeStatus: async () => ({ plan: null, activePlans: [] }),
        releaseSlot: async () => {
          throw new Error('unused');
        },
      },
    });

    // 1. Policy OFF (default) -> `exploration.enabled === false` + clear OFF guidance in markdown
    const offRes = await router.handleCall({
      connId: 1,
      guestReqId: 'ctx-off',
      method: 'bp.context',
      params: {},
      agent: dshAgent,
    });
    assert.equal(offRes.ok, true);
    const offPayload = offRes.result as BpContextPayload;
    assert.ok(offPayload.exploration);
    assert.equal(offPayload.exploration.enabled, false);
    assert.equal(offPayload.exploration.activeSlotCount, 0);
    assert.equal(offPayload.exploration.maxConcurrentSlots, 4);
    assert.deepEqual(offPayload.exploration.activeSlots, []);
    assert.ok(offPayload.markdown.includes('Parallel Exploration (OFF)'));
    assert.ok(offPayload.markdown.includes('🤖 自主探索'));
    assert.ok(!JSON.stringify(offPayload).includes(workspaceDir));

    // 2. Policy ENABLED + active CoW slot -> `exploration.enabled === true` + slot summary + ZERO hostPath
    slotManager.setPolicy({
      enabled: true,
      maxConcurrentSlots: 4,
      maxBranchesPerTask: 8,
      allowMultiHarnessParallel: true,
    });
    const activeSlot = await slotManager.createExplorationSlot({
      sourceGrantId: grant.id,
      baseNodeId: baseNode.nodeId,
      baseSnapshotId: snap.snapshotId,
      branchLabel: 'dsh · 快速方案',
      premise: '验证并行探索上下文透出',
      assignedHarness: dshAgent,
      initiatedBy: 'agent',
    });

    const onRes = await router.handleCall({
      connId: 2,
      guestReqId: 'ctx-on',
      method: 'bp.context',
      params: {},
      agent: dshAgent,
    });
    assert.equal(onRes.ok, true);
    const onPayload = onRes.result as BpContextPayload;
    assert.ok(onPayload.exploration);
    assert.equal(onPayload.exploration.enabled, true);
    assert.equal(onPayload.exploration.activeSlotCount, 1);
    assert.equal(onPayload.exploration.maxBranchesPerTask, 8);
    assert.equal(onPayload.exploration.activeSlots.length, 1);
    assert.equal(onPayload.exploration.activeSlots[0]!.slotId, activeSlot.slotId);
    assert.equal(onPayload.exploration.activeSlots[0]!.branchLabel, 'dsh · 快速方案');
    assert.equal(onPayload.exploration.activeSlots[0]!.guestPath, activeSlot.guestPath);
    assert.equal(onPayload.exploration.activeSlots[0]!.harness, 'dsh explorer');
    assert.ok(onPayload.markdown.includes('Parallel Exploration (ENABLED)'));
    assert.ok(onPayload.markdown.includes('1/4 active slot(s)'));
    assert.ok(onPayload.markdown.includes(activeSlot.guestPath));
    assert.ok(onPayload.markdown.includes('验证并行探索上下文透出'));
    // Strictly ZERO host paths leaked!
    const serializedOn = JSON.stringify(onPayload);
    assert.ok(!serializedOn.includes(slotsDir));
    assert.ok(!serializedOn.includes(workspaceDir));
    assert.ok(!serializedOn.includes('hostPath'));
    assert.ok(!serializedOn.includes('hostSlotDir'));

    // 3. Codex P0-2 Blinding — Human Takeover (pre-check skips listSlots & omits exploration completely!)
    const callsBeforeHuman = listSlotsCalls;
    controller.beginHumanTakeover();
    const humanRes = await router.handleCall({
      connId: 3,
      guestReqId: 'ctx-human',
      method: 'bp.context',
      params: {},
      agent: dshAgent,
    });
    assert.equal(humanRes.ok, true);
    const humanPayload = humanRes.result as BpContextPayload;
    assert.equal(listSlotsCalls, callsBeforeHuman, 'Human blinding MUST skip explorationHandlers.listSlots');
    assert.equal(humanPayload.exploration, undefined);
    assert.ok(!humanPayload.markdown.includes('Parallel Exploration'));
    assert.ok(!humanPayload.markdown.includes(activeSlot.guestPath));
    assert.ok(!humanPayload.markdown.includes('验证并行探索上下文透出'));

    // 4. Codex P0-2 Blinding — Mid-flight Takeover post-check drops exploration even if listSlots ran!
    await controller.completeHumanHandoff();
    onListSlotsHook = () => {
      controller.beginHumanTakeover();
    };
    const raceRes = await router.handleCall({
      connId: 4,
      guestReqId: 'ctx-race-takeover',
      method: 'bp.context',
      params: {},
      agent: dshAgent,
    });
    onListSlotsHook = null;
    assert.equal(raceRes.ok, true);
    const racePayload = raceRes.result as BpContextPayload;
    assert.equal(racePayload.exploration, undefined);
    assert.ok(!racePayload.markdown.includes('Parallel Exploration'));
    assert.ok(!racePayload.markdown.includes(activeSlot.guestPath));

    // 5. Codex P0-2 Blinding — Paused VM state skips listSlots & omits exploration completely!
    await controller.completeHumanHandoff();
    vmState = 'paused';
    const callsBeforePaused = listSlotsCalls;
    const pausedRes = await router.handleCall({
      connId: 5,
      guestReqId: 'ctx-paused',
      method: 'bp.context',
      params: {},
      agent: dshAgent,
    });
    assert.equal(pausedRes.ok, true);
    const pausedPayload = pausedRes.result as BpContextPayload;
    assert.equal(listSlotsCalls, callsBeforePaused, 'Paused blinding MUST skip explorationHandlers.listSlots');
    assert.equal(pausedPayload.exploration, undefined);
    assert.ok(!pausedPayload.markdown.includes('Parallel Exploration'));
    assert.ok(!pausedPayload.markdown.includes(activeSlot.guestPath));
  });
});

// ===========================================================================
// 3. Stage 7.1 Frontend UI, Security, CSP, 5-Button Topbar & dist/ui Parity
// ===========================================================================

describe('Stage 7.1 UI Safety, Inline Node Management Controls & Redlines', () => {
  it('enforces Stage 7.1 inline edit/delete/prune/cleanup DOM controls, zero window.confirm/window.blur/raw HTML, strict CSP, 5-button Glass topbar, and dist/ui === src/ui', () => {
    const glassHtml = fs.readFileSync(path.join(uiDir, 'glass.html'), 'utf8');
    const glassJs = fs.readFileSync(path.join(uiDir, 'glass.js'), 'utf8');

    // 1. Strict CSP + zero unsafe HTML injection + zero window.blur + zero window.confirm
    assert.match(glassHtml, /Content-Security-Policy/i);
    assert.doesNotMatch(glassJs, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
    assert.doesNotMatch(glassJs, /\bwindow\.blur\s*\(/);
    assert.doesNotMatch(glassJs, /\bwindow\.confirm\s*\(/);

    // 2. Exact 5 Glass macOS topbar buttons unchanged
    const actionsMatch = glassHtml.match(/<div class="macos-tb-actions">([\s\S]*?)<\/div>/);
    assert.ok(actionsMatch, 'Missing .macos-tb-actions container in glass.html');
    const buttonIds = [...actionsMatch[1]!.matchAll(/<button[^>]*\bid="([^"]+)"/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(buttonIds, [
      'btn-macos-process-tree',
      'btn-macos-spatial-steer',
      'btn-macos-more',
      'btn-vm-takeover',
      'btn-vm-handoff',
    ]);

    // 3. Stage 7.1 inline node management controls present in glass.html & wired in glass.js
    for (const id of [
      'tree-node-edit-bar',
      'tree-node-edit-label',
      'tree-node-edit-note',
      'tree-node-edit-premise',
      'tree-node-confirm-bar',
      'btn-tree-node-edit',
      'btn-tree-node-delete',
      'btn-tree-branch-prune',
      'btn-tree-cleanup-baselines',
    ]) {
      assert.ok(glassHtml.includes(`id="${id}"`), `Missing Stage 7.1 DOM element #${id} in glass.html`);
    }
    for (const apiName of [
      'vmTreeUpdateNode',
      'vmTreeUpdateBranch',
      'vmTreeDeleteNode',
      'vmTreePruneBranch',
      'vmTreeCleanupBaselines',
    ]) {
      assert.ok(glassJs.includes(apiName), `Missing Stage 7.1 preload hook ${apiName} in glass.js`);
    }

    // 3b. Preload & main-process IPC contract verification
    const preloadSrc = fs.readFileSync(
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'preload', 'glass-preload.cts'),
      'utf8',
    );
    const vmManagerSrc = fs.readFileSync(
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'vm-manager.ts'),
      'utf8',
    );
    for (const apiName of [
      'vmTreeUpdateNode',
      'vmTreeUpdateBranch',
      'vmTreeDeleteNode',
      'vmTreePruneBranch',
      'vmTreeCleanupBaselines',
    ]) {
      assert.ok(preloadSrc.includes(apiName), `Missing ${apiName} in glass-preload.cts`);
    }
    for (const action of [
      'update_node_metadata',
      'update_branch_metadata',
      'delete_node',
      'prune_branch',
      'cleanup_boot_baselines',
      'collectActiveProtectedTreeIds',
    ]) {
      assert.ok(vmManagerSrc.includes(action), `Missing Stage 7.1 handler/guard ${action} in vm-manager.ts`);
    }

    // 4. All src/ui/* files mirrored byte-for-byte in dist/ui/*
    assert.ok(fs.existsSync(distUiDir), 'dist/ui directory must exist');
    for (const fileName of fs.readdirSync(uiDir)) {
      const srcPath = path.join(uiDir, fileName);
      if (!fs.statSync(srcPath).isFile()) continue;
      const distPath = path.join(distUiDir, fileName);
      assert.ok(fs.existsSync(distPath), `Missing mirrored dist/ui/${fileName}`);
      const srcHash = crypto.createHash('sha256').update(fs.readFileSync(srcPath)).digest('hex');
      const distHash = crypto.createHash('sha256').update(fs.readFileSync(distPath)).digest('hex');
      assert.equal(srcHash, distHash, `dist/ui/${fileName} is out of sync with src/ui/${fileName}`);
    }
  });

  it('keeps external Host MCP at exact 15 tools, GUEST_CALL_METHODS at exact 26, and packages/macos-vm/bin/* untouched', () => {
    assert.equal(M1_MCP_TOOLS.length, 15);
    assert.equal(GUEST_CALL_METHODS.length, 26);

    const dirtyBin = execFileSync(
      'git',
      ['status', '--porcelain', '--', 'packages/macos-vm/bin'],
      { cwd: repoRoot, encoding: 'utf8' },
    ).trim();
    assert.equal(dirtyBin, '', `packages/macos-vm/bin/* MUST remain untouched during Stage 7.1:\n${dirtyBin}`);
  });
});
