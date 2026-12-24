/**
 * Stage 7 (#367 Task 7): Crash Recovery & Durable Transaction Gate Tests.
 *
 * Covers:
 * A. Three-Layer Multi-Node Merge (`MultiNodeMergeOrchestrator` + `DurableOperationLog`
 *    + `ProcessTreeStore` + `HumanDecisionStore` + `ApfsFolderTimeMachine` + `DesiredMountTable`):
 *    - Breakpoint (a): Crash AFTER intent persisted (`after_intent_saved`), BEFORE publish ->
 *      cancels cleanly, target untouched, double-restart byte-identical, subsequent re-commit succeeds.
 *    - Breakpoint (b): Crash AFTER atomic publish + read-back (`after_publish_before_tree`),
 *      BEFORE ProcessTree DAG node, HumanDecisionStore, and Layer 3 merge-slot cleanup ->
 *      backfills both views exactly once (true multi-parent `mergeParentNodeIds` DAG node + confirmed
 *      decision), unregisters & retires Layer 3 `bp-merge-*` slot, double-restart byte-identical.
 *    - Breakpoint (c): Crash AFTER publish + ProcessTree sealed (`after_publish_before_decision`),
 *      BEFORE Decision persisted -> backfills ONLY missing decision view (0 duplicate DAG nodes),
 *      plus (c2) crash at `after_tree_before_reconcile` -> reconciles with 0 duplicate writes,
 *      double-restart byte-identical.
 *    - Concurrent human edit after crash -> NEVER rolls back, locks target (`TARGET_LOCKED` /
 *      `rejected_target_locked`), preserves candidate bundle, survives 2 restarts, unlocks cleanly via
 *      `unlockTargetAfterHumanResolution`.
 *    - Guardrail 1 persistence failure (`beforeRename` EIO) -> fail-closed, 0 file/tree/decision changes.
 *
 * B. Multi-Harness Exploration Slot Release / Revocation Interruption & Crash Recovery
 *    (`ExplorationSlotManager` + `DesiredMountTable`):
 *    - Mid-clone crash leaving orphan `.staging-*` + failing clone -> cleaned on restart, retired IDs
 *      never reused, active slots intact, double-restart identical.
 *    - Mid-clone grant revocation / RO downgrade (`GRANT_REVOKED_DURING_CLONE`) -> cleaned, never mounted,
 *      mountName permanently retired across restarts.
 *    - Grant disabled/revoked while down, damaged/symlinked slot dir while down, lease TTL expiry while
 *      down, explicit `releaseSlot` preserving sealed checkpoints, and `DesiredMountTable` monotonic
 *      generation rejection preventing stale pre-revocation mount resurrection.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { SharedFolderGrant } from '@batonpass/protocol';
import { ApfsFolderTimeMachine } from '../src/apfs-clone.js';
import {
  ExplorationSlotError,
  ExplorationSlotManager,
} from '../src/exploration-slot-manager.js';
import { HumanDecisionStore } from '../src/human-decisions.js';
import { DesiredMountTable, MountTableError } from '../src/mount-table.js';
import {
  createMultiNodeMergeStartupVerifier,
  MultiNodeMergeOrchestrator,
} from '../src/multi-node-merge.js';
import {
  computeFileSha256,
  DurableOperationLog,
  OperationLogError,
} from '../src/operation-log.js';
import { ProcessTreeStore } from '../src/process-tree.js';
import {
  DEFAULT_VISIT_TEMPLATE_V1,
  parseTemplateWorkbook,
  writeTemplateWorkbook,
} from '../src/spreadsheet-template.js';

const V1_HEADERS = Object.keys(DEFAULT_VISIT_TEMPLATE_V1.canonicalToHeader);

interface VisitRow {
  visitId: string;
  companyId: string;
  companyName: string;
  arrivalTime: string;
  walkingSegment: string;
  address: string;
  notes: string;
  quoteAmount: string;
  quoteQuarter: string;
}

function makeVisitRows(): VisitRow[] {
  return [
    {
      visitId: 'V17',
      companyId: 'CO_A',
      companyName: '星辰精密',
      arrivalTime: '09:00',
      walkingSegment: '正门 8 分钟',
      address: '创新路 100 号 A 栋',
      notes: '前台登记',
      quoteAmount: '120000',
      quoteQuarter: '2026-Q4',
    },
    {
      visitId: 'V18',
      companyId: 'CO_B',
      companyName: '海岳机电',
      arrivalTime: '11:00',
      walkingSegment: '南门 5 分钟',
      address: '创新路 100 号 B 栋',
      notes: '带样品册',
      quoteAmount: '86000',
      quoteQuarter: '2026-Q4',
    },
  ];
}

function writeVisitsXlsx(filePath: string, rows: VisitRow[]): void {
  writeTemplateWorkbook(filePath, {
    sheetName: 'Visits',
    headers: V1_HEADERS,
    rows: rows.map((r) => ({ ...r })),
    mapping: DEFAULT_VISIT_TEMPLATE_V1,
  });
}

function readXlsxCell(filePath: string, visitId: string, companyId: string, field: string): string {
  const parsed = parseTemplateWorkbook(filePath, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
  assert.equal(parsed.status, 'ok', `Expected clean workbook at ${filePath}`);
  const row = parsed.rows.find((r) => r.visitId === visitId && r.companyId === companyId);
  assert.ok(row, `Missing row (${visitId}, ${companyId})`);
  return row.fields[field] ?? '';
}

async function withTempDir<T>(prefix: string, fn: (tmpRoot: string) => Promise<T> | T): Promise<T> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), `.${prefix}`));
  try {
    return await fn(tmpRoot);
  } finally {
    // Ensure any read-only Layer 3 input trees can be cleaned cleanly
    const makeWritable = (p: string): void => {
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) return;
        if (st.isDirectory()) {
          fs.chmodSync(p, 0o700);
          for (const entry of fs.readdirSync(p)) {
            makeWritable(path.join(p, entry));
          }
        } else if (st.isFile()) {
          fs.chmodSync(p, 0o600);
        }
      } catch {}
    };
    makeWritable(tmpRoot);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

interface MergeFixtureEnv {
  tmpRoot: string;
  targetDir: string;
  grant: SharedFolderGrant;
  logDir: string;
  stagingDir: string;
  treePath: string;
  draftsDir: string;
  decisionsPath: string;
  snapshotsDir: string;
  baseNodeId: string;
  nodeAId: string;
  nodeBId: string;
  branchAId: string;
  branchBId: string;
  timeMachine: ApfsFolderTimeMachine;
}

/**
 * Creates a realistic 3-node DAG (Base LCA + Branch A + Branch B) with real sealed snapshots
 * in `ApfsFolderTimeMachine` and `ProcessTreeStore`, covering Layer 1 (`cover.txt`, `appendix.txt`),
 * Layer 2 (`route.xlsx`, `config.json`, `README.md`), and optional Layer 3 (`deck.pptx`).
 * Leaves `targetDir` cleanly at Base state ready for merge commit & crash testing.
 */
async function setupMultiNodeMergeFixture(
  tmpRoot: string,
  opts: { includeLayer3Pptx?: boolean } = {},
): Promise<MergeFixtureEnv> {
  const targetDir = path.join(tmpRoot, 'workspace');
  const logDir = path.join(tmpRoot, 'op-log');
  const stagingDir = path.join(tmpRoot, 'merge-staging');
  const treePath = path.join(tmpRoot, 'process-tree.json');
  const draftsDir = path.join(tmpRoot, 'tree-drafts');
  const decisionsPath = path.join(tmpRoot, 'human-decisions.json');
  const snapshotsDir = path.join(tmpRoot, 'snapshots');

  fs.mkdirSync(targetDir, { recursive: true });

  const grant: SharedFolderGrant = {
    id: 'grant_ws_1',
    hostPath: targetDir,
    mountName: 'Workspace',
    mode: 'rw',
    enabled: true,
    addedAt: 1_760_000_000_000,
  };

  const timeMachine = new ApfsFolderTimeMachine({ snapshotsDir, homeDir: tmpRoot });
  const tree = new ProcessTreeStore({ storePath: treePath, draftsDir });

  // 1. Write Base files and seal Base LCA node on main branch
  fs.writeFileSync(path.join(targetDir, 'cover.txt'), 'COVER_BASE\n');
  fs.writeFileSync(path.join(targetDir, 'appendix.txt'), 'APPENDIX_BASE\n');
  fs.writeFileSync(
    path.join(targetDir, 'config.json'),
    `${JSON.stringify({ theme: 'light', timeout: 30 }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(targetDir, 'README.md'),
    '# Plan\n\n## 引言\nBase intro.\n\n## 路线安排\nBase route.\n',
  );
  writeVisitsXlsx(path.join(targetDir, 'route.xlsx'), makeVisitRows());
  if (opts.includeLayer3Pptx) {
    fs.writeFileSync(path.join(targetDir, 'proposal.pptx'), Buffer.from('PPTX_BASE_BYTES'));
  }

  const snapBase = await timeMachine.createSnapshot(grant, 'base');
  const baseNode = tree.recordSealedCheckpoint(
    {
      checkpointId: 'cp_base',
      seq: 1,
      timestamp: 1_760_000_001_000,
      label: '共同基线 Base',
      trigger: 'manual',
      sharedFolderSnapshots: [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
          snapshotId: snapBase.snapshotId,
          fileCount: snapBase.fileCount,
          method: snapBase.method,
        },
      ],
      changedFileCount: 5,
    },
    { branchId: 'br_main' },
  );

  // 2. Materialize Branch A edits and seal Node A
  const forkA = tree.recordExploreSlotBranch({
    baseNodeId: baseNode.nodeId,
    label: '路线甲（提前到达）',
    premise: '第一站改 09:30 并换深色主题',
    slotId: 'slot_a',
    exploreMode: 'directory_slot',
    assignedHarness: { agentId: 'dsh-1', harness: 'dsh', label: 'dsh' },
  });
  fs.writeFileSync(path.join(targetDir, 'cover.txt'), 'COVER_FROM_A\n');
  fs.writeFileSync(
    path.join(targetDir, 'config.json'),
    `${JSON.stringify({ theme: 'dark', timeout: 30 }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(targetDir, 'README.md'),
    '# Plan\n\n## 引言\nUpdated intro from A.\n\n## 路线安排\nBase route.\n',
  );
  const rowsA = makeVisitRows();
  rowsA[0]!.arrivalTime = '09:30';
  writeVisitsXlsx(path.join(targetDir, 'route.xlsx'), rowsA);
  if (opts.includeLayer3Pptx) {
    fs.writeFileSync(path.join(targetDir, 'proposal.pptx'), Buffer.from('PPTX_FROM_A_COVER'));
  }
  const snapA = await timeMachine.createSnapshot(grant, 'node-a');
  const nodeA = tree.recordSealedCheckpoint(
    {
      checkpointId: 'cp_node_a',
      seq: 2,
      timestamp: 1_760_000_002_000,
      label: '节点 A',
      trigger: 'manual',
      sharedFolderSnapshots: [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
          snapshotId: snapA.snapshotId,
          fileCount: snapA.fileCount,
          method: snapA.method,
        },
      ],
      changedFileCount: 4,
    },
    { branchId: forkA.branch.branchId },
  );

  // 3. Reset to Base, materialize Branch B edits and seal Node B
  await timeMachine.restoreSnapshot(grant, snapBase.snapshotId);
  const forkB = tree.recordExploreSlotBranch({
    baseNodeId: baseNode.nodeId,
    label: '路线乙（访客入口）',
    premise: '改走楼后访客入口 3 分钟',
    slotId: 'slot_b',
    exploreMode: 'directory_slot',
    assignedHarness: { agentId: 'cc-1', harness: 'claude-code', label: 'claude-code' },
  });
  fs.writeFileSync(path.join(targetDir, 'appendix.txt'), 'APPENDIX_FROM_B\n');
  fs.writeFileSync(
    path.join(targetDir, 'config.json'),
    `${JSON.stringify({ theme: 'light', timeout: 60 }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(targetDir, 'README.md'),
    '# Plan\n\n## 引言\nBase intro.\n\n## 路线安排\nVisitor entrance route from B.\n',
  );
  const rowsB = makeVisitRows();
  rowsB[0]!.walkingSegment = '楼后 3 分钟';
  writeVisitsXlsx(path.join(targetDir, 'route.xlsx'), rowsB);
  if (opts.includeLayer3Pptx) {
    fs.writeFileSync(path.join(targetDir, 'proposal.pptx'), Buffer.from('PPTX_FROM_B_MAP'));
  }
  const snapB = await timeMachine.createSnapshot(grant, 'node-b');
  const nodeB = tree.recordSealedCheckpoint(
    {
      checkpointId: 'cp_node_b',
      seq: 3,
      timestamp: 1_760_000_003_000,
      label: '节点 B',
      trigger: 'manual',
      sharedFolderSnapshots: [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
          snapshotId: snapB.snapshotId,
          fileCount: snapB.fileCount,
          method: snapB.method,
        },
      ],
      changedFileCount: 4,
    },
    { branchId: forkB.branch.branchId },
  );

  // 4. Restore live targetDir back to Base state
  await timeMachine.restoreSnapshot(grant, snapBase.snapshotId);

  return {
    tmpRoot,
    targetDir,
    grant,
    logDir,
    stagingDir,
    treePath,
    draftsDir,
    decisionsPath,
    snapshotsDir,
    baseNodeId: baseNode.nodeId,
    nodeAId: nodeA.nodeId,
    nodeBId: nodeB.nodeId,
    branchAId: forkA.branch.branchId,
    branchBId: forkB.branch.branchId,
    timeMachine,
  };
}

describe('Stage 7: Multi-Node Merge & Exploration Slot Crash Recovery Gate Tests', () => {
  it('Multi-Node Merge Breakpoint (a): crash AFTER intent saved and BEFORE publish cancels cleanly, is byte-identical across 2 restarts, and allows safe re-commit', async () => {
    await withTempDir('bp-s7-crash-a-', async (tmpRoot) => {
      const fx = await setupMultiNodeMergeFixture(tmpRoot);
      const origXlsxSha = computeFileSha256(path.join(fx.targetDir, 'route.xlsx'))!;
      const origCover = fs.readFileSync(path.join(fx.targetDir, 'cover.txt'), 'utf8');

      // 1. Plan & crash right after intent persisted (`after_intent_saved`)
      const opLog1 = new DurableOperationLog({ logDir: fx.logDir });
      const tree1 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisions1 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const orch1 = new MultiNodeMergeOrchestrator({
        stagingDir: fx.stagingDir,
        processTree: tree1,
        timeMachine: fx.timeMachine,
        operationLog: opLog1,
        humanDecisions: decisions1,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const plan = await orch1.planMultiNodeMerge({
        selectedNodeIds: [fx.nodeAId, fx.nodeBId],
        instruction: '保留 A 的封面和到达时间，取 B 的步行段和附录',
        targetBranchId: 'br_main',
      });
      assert.equal(plan.baseNodeId, fx.baseNodeId);
      assert.equal(plan.status, 'planned');

      await assert.rejects(
        () =>
          orch1.commitMultiNodeMerge(plan.mergeId, {
            humanConfirmed: true,
            crashHook: (stage) => {
              if (stage === 'after_intent_saved') {
                throw new Error('SIMULATED_S7_CRASH_AFTER_INTENT');
              }
            },
          }),
        /SIMULATED_S7_CRASH_AFTER_INTENT/,
      );

      // Zero files mutated, zero DAG merge nodes, zero decisions, 1 unsettled intent_saved
      assert.equal(computeFileSha256(path.join(fx.targetDir, 'route.xlsx')), origXlsxSha);
      assert.equal(fs.readFileSync(path.join(fx.targetDir, 'cover.txt'), 'utf8'), origCover);
      assert.equal(tree1.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 0);
      assert.equal(decisions1.listDecisions().length, 0);
      const unsettled = opLog1.listIntents({ unsettledOnly: true });
      assert.equal(unsettled.length, 1);
      assert.equal(unsettled[0]!.status, 'intent_saved');
      const crashedTxId = unsettled[0]!.txId;

      // 2. Restart #1: reconciles -> cancelled_not_executed
      const opLogR1 = new DurableOperationLog({ logDir: fx.logDir });
      const treeR1 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisionsR1 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const verifierR1 = createMultiNodeMergeStartupVerifier({
        processTree: treeR1,
        timeMachine: fx.timeMachine,
        humanDecisions: decisionsR1,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const rep1 = await opLogR1.reconcileOnStartup(verifierR1);
      assert.equal(rep1.requiresHumanReview, false);
      assert.deepEqual(rep1.lockedTargets, []);
      assert.equal(rep1.entries[0]!.outcome, 'cancelled_not_executed');
      assert.equal(opLogR1.getIntent(crashedTxId)?.status, 'cancelled');
      assert.equal(treeR1.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 0);
      assert.equal(decisionsR1.listDecisions().length, 0);
      assert.equal(computeFileSha256(path.join(fx.targetDir, 'route.xlsx')), origXlsxSha);

      const opLogBytesR1 = fs.readFileSync(opLogR1.getStorePath(), 'utf8');
      const treeBytesR1 = fs.readFileSync(fx.treePath, 'utf8');

      // 3. Restart #2: strictly idempotent, ZERO disk writes, byte-identical
      let r2Writes = 0;
      const opLogR2 = new DurableOperationLog({
        logDir: fx.logDir,
        faultHooks: { afterPersist: () => (r2Writes += 1) },
      });
      const treeR2 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisionsR2 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const verifierR2 = createMultiNodeMergeStartupVerifier({
        processTree: treeR2,
        timeMachine: fx.timeMachine,
        humanDecisions: decisionsR2,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const rep2 = await opLogR2.reconcileOnStartup(verifierR2);
      assert.equal(r2Writes, 0);
      assert.equal(rep2.entries[0]!.outcome, 'already_settled');
      assert.deepEqual(rep2.lockedTargets, []);
      assert.deepEqual(opLogR2.listIntents(), opLogR1.listIntents());
      assert.equal(fs.readFileSync(opLogR2.getStorePath(), 'utf8'), opLogBytesR1);
      assert.equal(fs.readFileSync(fx.treePath, 'utf8'), treeBytesR1);

      // 4. Subsequent human-confirmed re-commit advances past cancelled txId and succeeds cleanly
      const orchR2 = new MultiNodeMergeOrchestrator({
        stagingDir: fx.stagingDir,
        processTree: treeR2,
        timeMachine: fx.timeMachine,
        operationLog: opLogR2,
        humanDecisions: decisionsR2,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });
      const retryRes = await orchR2.commitMultiNodeMerge(plan.mergeId, { humanConfirmed: true });
      assert.equal(retryRes.status, 'committed');
      assert.notEqual(retryRes.txId, crashedTxId);
      assert.equal(readXlsxCell(path.join(fx.targetDir, 'route.xlsx'), 'V17', 'CO_A', 'arrivalTime'), '09:30');
      assert.equal(readXlsxCell(path.join(fx.targetDir, 'route.xlsx'), 'V17', 'CO_A', 'walkingSegment'), '楼后 3 分钟');
      assert.equal(treeR2.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 1);
      assert.equal(decisionsR2.listDecisions().length, 1);
    });
  });

  it('Multi-Node Merge Breakpoint (b): crash AFTER Layer 1+2+3 atomic publish and BEFORE DAG tree/decision/slot cleanup backfills once, unmounts & retires Layer 3 merge slot, and is byte-identical across 2 restarts', async () => {
    await withTempDir('bp-s7-crash-b-', async (tmpRoot) => {
      const fx = await setupMultiNodeMergeFixture(tmpRoot, { includeLayer3Pptx: true });

      const mountTable1 = new DesiredMountTable({ homeDir: tmpRoot });
      const opLog1 = new DurableOperationLog({ logDir: fx.logDir });
      const tree1 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisions1 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const orch1 = new MultiNodeMergeOrchestrator({
        stagingDir: fx.stagingDir,
        processTree: tree1,
        timeMachine: fx.timeMachine,
        mountTable: mountTable1,
        operationLog: opLog1,
        humanDecisions: decisions1,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const plan = await orch1.planMultiNodeMerge({
        selectedNodeIds: [fx.nodeAId, fx.nodeBId],
        instruction: '保留 A 的封面和到达时间，取 B 的步行段和附录，综合两版 proposal.pptx',
        targetBranchId: 'br_main',
      });
      assert.equal(plan.requiresAgentSlot, true);

      // Open Layer 3 isolated merge slot, harness produces merged proposal.pptx, host verifies
      const slotView = orch1.openAgentMergeSlot(plan.mergeId);
      assert.match(slotView.mountName, /^bp-merge-/);
      assert.ok(mountTable1.getEntryBySlotId(slotView.slotId));

      const slotPaths = orch1.getAgentMergeSlotHostPaths(plan.mergeId);
      assert.ok(slotPaths);
      fs.writeFileSync(
        path.join(slotPaths.outputDir, 'proposal.pptx'),
        Buffer.from('PPTX_MERGED_A_COVER_PLUS_B_MAP'),
      );
      orch1.submitAgentMergeOutput(plan.mergeId, {
        agent: { agentId: 'cc-merge', harness: 'claude-code', label: 'claude-code' },
        summary: 'Merged A cover with B visitor entrance map',
      });
      const verified = orch1.verifyAgentMergeOutput(plan.mergeId);
      assert.equal(verified.readyForHumanConfirm, true);

      // Crash AFTER atomic publish + full read-back, BEFORE ProcessTree DAG node & HumanDecisionStore!
      await assert.rejects(
        () =>
          orch1.commitMultiNodeMerge(plan.mergeId, {
            humanConfirmed: true,
            crashHook: (stage) => {
              if (stage === 'after_publish_before_tree') {
                throw new Error('SIMULATED_S7_CRASH_AFTER_PUBLISH_BEFORE_TREE');
              }
            },
          }),
        /SIMULATED_S7_CRASH_AFTER_PUBLISH_BEFORE_TREE/,
      );

      // Published files are already on disk (Layer 1 + Layer 2 + Layer 3)
      assert.equal(fs.readFileSync(path.join(fx.targetDir, 'cover.txt'), 'utf8'), 'COVER_FROM_A\n');
      assert.equal(fs.readFileSync(path.join(fx.targetDir, 'appendix.txt'), 'utf8'), 'APPENDIX_FROM_B\n');
      assert.equal(readXlsxCell(path.join(fx.targetDir, 'route.xlsx'), 'V17', 'CO_A', 'arrivalTime'), '09:30');
      assert.equal(readXlsxCell(path.join(fx.targetDir, 'route.xlsx'), 'V17', 'CO_A', 'walkingSegment'), '楼后 3 分钟');
      assert.equal(readXlsxCell(path.join(fx.targetDir, 'route.xlsx'), 'V18', 'CO_B', 'arrivalTime'), '11:00');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.targetDir, 'config.json'), 'utf8')), {
        theme: 'dark',
        timeout: 60,
      });
      assert.equal(
        fs.readFileSync(path.join(fx.targetDir, 'proposal.pptx'), 'utf8'),
        'PPTX_MERGED_A_COVER_PLUS_B_MAP',
      );

      // Neither ProcessTree DAG node nor HumanDecision nor slot cleanup happened before crash
      assert.equal(tree1.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 0);
      assert.equal(decisions1.listDecisions().length, 0);
      assert.ok(mountTable1.getEntryBySlotId(slotView.slotId));

      const unsettled = opLog1.listIntents({ unsettledOnly: true });
      assert.equal(unsettled.length, 1);
      assert.equal(unsettled[0]!.status, 'published');
      assert.deepEqual(unsettled[0]!.backfilledViews, []);
      const txId = unsettled[0]!.txId;

      // Restart #1: reconciles -> backfills process_tree (multi-parent DAG) + human_decisions + unmounts Layer 3 slot!
      const mountTableR1 = new DesiredMountTable({ homeDir: tmpRoot });
      mountTableR1.registerMergeSlot({
        mountName: slotView.mountName,
        hostPath: slotPaths.slotRootDir,
        slotId: slotView.slotId,
        grantId: fx.grant.id,
      });
      assert.ok(mountTableR1.getEntryBySlotId(slotView.slotId));

      const opLogR1 = new DurableOperationLog({ logDir: fx.logDir });
      const treeR1 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisionsR1 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const verifierR1 = createMultiNodeMergeStartupVerifier({
        processTree: treeR1,
        timeMachine: fx.timeMachine,
        humanDecisions: decisionsR1,
        mountTable: mountTableR1,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const rep1 = await opLogR1.reconcileOnStartup(verifierR1);
      assert.equal(rep1.requiresHumanReview, false);
      assert.deepEqual(rep1.lockedTargets, []);
      assert.equal(rep1.entries[0]!.outcome, 'reconciled_backfilled');
      assert.deepEqual(rep1.entries[0]!.backfilledViews, ['process_tree', 'human_decisions']);
      assert.equal(opLogR1.getIntent(txId)?.status, 'reconciled');

      // Layer 3 merge slot unmounted & permanently retired in DesiredMountTable
      assert.equal(mountTableR1.getEntryBySlotId(slotView.slotId), null);
      assert.throws(
        () =>
          mountTableR1.registerMergeSlot({
            mountName: slotView.mountName,
            hostPath: slotPaths.slotRootDir,
            slotId: 'slot_reuse_attempt',
          }),
        (err: unknown) => err instanceof MountTableError && err.code === 'RETIRED_MOUNT_NAME',
      );

      // Exactly 1 true multi-parent DAG merge node + both original branches preserved + 1 confirmed decision
      const mergeNodesR1 = treeR1.listNodes().filter((n) => n.nodeRole === 'merge_commit');
      assert.equal(mergeNodesR1.length, 1);
      assert.deepEqual(mergeNodesR1[0]!.mergeParentNodeIds, [fx.nodeAId, fx.nodeBId]);
      assert.equal(mergeNodesR1[0]!.humanVerified, true);
      assert.ok(treeR1.getBranch(fx.branchAId));
      assert.ok(treeR1.getBranch(fx.branchBId));

      const decsR1 = decisionsR1.listDecisions();
      assert.equal(decsR1.length, 1);
      assert.equal(decsR1[0]!.provenance, 'human_verified');
      assert.equal(decsR1[0]!.status, 'confirmed');

      const opLogBytesR1 = fs.readFileSync(opLogR1.getStorePath(), 'utf8');
      const treeBytesR1 = fs.readFileSync(fx.treePath, 'utf8');
      const decBytesR1 = fs.readFileSync(fx.decisionsPath, 'utf8');

      // Restart #2: ZERO writes, ZERO duplicate DAG nodes, ZERO duplicate decisions, byte-identical!
      let r2Writes = 0;
      const opLogR2 = new DurableOperationLog({
        logDir: fx.logDir,
        faultHooks: { afterPersist: () => (r2Writes += 1) },
      });
      const treeR2 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisionsR2 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const verifierR2 = createMultiNodeMergeStartupVerifier({
        processTree: treeR2,
        timeMachine: fx.timeMachine,
        humanDecisions: decisionsR2,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const rep2 = await opLogR2.reconcileOnStartup(verifierR2);
      assert.equal(r2Writes, 0);
      assert.equal(rep2.entries[0]!.outcome, 'already_settled');
      assert.equal(treeR2.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 1);
      assert.equal(decisionsR2.listDecisions().length, 1);
      assert.equal(fs.readFileSync(opLogR2.getStorePath(), 'utf8'), opLogBytesR1);
      assert.equal(fs.readFileSync(fx.treePath, 'utf8'), treeBytesR1);
      assert.equal(fs.readFileSync(fx.decisionsPath, 'utf8'), decBytesR1);
    });
  });

  it('Multi-Node Merge Breakpoint (c) & (c2): crash right BEFORE decision persisted (after DAG node sealed) and right BEFORE markReconciled -> backfills ONLY missing views with zero duplicates across 2 restarts', async () => {
    // Subcase (c1): crash at `after_publish_before_decision`
    await withTempDir('bp-s7-crash-c1-', async (tmpRoot) => {
      const fx = await setupMultiNodeMergeFixture(tmpRoot);
      const opLog1 = new DurableOperationLog({ logDir: fx.logDir });
      const tree1 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisions1 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const orch1 = new MultiNodeMergeOrchestrator({
        stagingDir: fx.stagingDir,
        processTree: tree1,
        timeMachine: fx.timeMachine,
        operationLog: opLog1,
        humanDecisions: decisions1,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const plan = await orch1.planMultiNodeMerge({
        selectedNodeIds: [fx.nodeAId, fx.nodeBId],
        instruction: '保留 A 的封面和到达时间，取 B 的步行段和附录',
        targetBranchId: 'br_main',
      });

      await assert.rejects(
        () =>
          orch1.commitMultiNodeMerge(plan.mergeId, {
            humanConfirmed: true,
            crashHook: (stage) => {
              if (stage === 'after_publish_before_decision') {
                throw new Error('SIMULATED_S7_CRASH_BEFORE_DECISION');
              }
            },
          }),
        /SIMULATED_S7_CRASH_BEFORE_DECISION/,
      );

      // ProcessTree DAG node IS already sealed & marked backfilled; Decision store is still empty!
      assert.equal(tree1.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 1);
      assert.equal(decisions1.listDecisions().length, 0);
      const txBefore = opLog1.listIntents({ unsettledOnly: true })[0]!;
      assert.equal(txBefore.status, 'published');
      assert.deepEqual(txBefore.backfilledViews, ['process_tree']);

      // Restart #1: backfills ONLY `human_decisions` (NEVER duplicates DAG node!)
      const opLogR1 = new DurableOperationLog({ logDir: fx.logDir });
      const treeR1 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisionsR1 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const verifierR1 = createMultiNodeMergeStartupVerifier({
        processTree: treeR1,
        timeMachine: fx.timeMachine,
        humanDecisions: decisionsR1,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const rep1 = await opLogR1.reconcileOnStartup(verifierR1);
      assert.equal(rep1.entries[0]!.outcome, 'reconciled_backfilled');
      assert.deepEqual(rep1.entries[0]!.backfilledViews, ['human_decisions']);
      assert.equal(treeR1.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 1);
      assert.equal(decisionsR1.listDecisions().length, 1);

      const opLogBytesR1 = fs.readFileSync(opLogR1.getStorePath(), 'utf8');
      const decBytesR1 = fs.readFileSync(fx.decisionsPath, 'utf8');

      // Restart #2: 0 writes, still 1 DAG node + 1 decision, byte-identical
      let r2Writes = 0;
      const opLogR2 = new DurableOperationLog({
        logDir: fx.logDir,
        faultHooks: { afterPersist: () => (r2Writes += 1) },
      });
      const treeR2 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisionsR2 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const rep2 = await opLogR2.reconcileOnStartup(
        createMultiNodeMergeStartupVerifier({
          processTree: treeR2,
          timeMachine: fx.timeMachine,
          humanDecisions: decisionsR2,
        }),
      );
      assert.equal(r2Writes, 0);
      assert.equal(rep2.entries[0]!.outcome, 'already_settled');
      assert.equal(treeR2.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 1);
      assert.equal(decisionsR2.listDecisions().length, 1);
      assert.equal(fs.readFileSync(opLogR2.getStorePath(), 'utf8'), opLogBytesR1);
      assert.equal(fs.readFileSync(fx.decisionsPath, 'utf8'), decBytesR1);
    });

    // Subcase (c2): crash at `after_tree_before_reconcile` (both views already persisted before markReconciled)
    await withTempDir('bp-s7-crash-c2-', async (tmpRoot) => {
      const fx = await setupMultiNodeMergeFixture(tmpRoot);
      const opLog1 = new DurableOperationLog({ logDir: fx.logDir });
      const tree1 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisions1 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const orch1 = new MultiNodeMergeOrchestrator({
        stagingDir: fx.stagingDir,
        processTree: tree1,
        timeMachine: fx.timeMachine,
        operationLog: opLog1,
        humanDecisions: decisions1,
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });

      const plan = await orch1.planMultiNodeMerge({
        selectedNodeIds: [fx.nodeAId, fx.nodeBId],
        instruction: '保留 A 的封面和到达时间，取 B 的步行段和附录',
        targetBranchId: 'br_main',
      });

      await assert.rejects(
        () =>
          orch1.commitMultiNodeMerge(plan.mergeId, {
            humanConfirmed: true,
            crashHook: (stage) => {
              if (stage === 'after_tree_before_reconcile') {
                throw new Error('SIMULATED_S7_CRASH_BEFORE_RECONCILE');
              }
            },
          }),
        /SIMULATED_S7_CRASH_BEFORE_RECONCILE/,
      );

      assert.equal(tree1.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 1);
      assert.equal(decisions1.listDecisions().length, 1);

      const opLogR1 = new DurableOperationLog({ logDir: fx.logDir });
      const treeR1 = new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir });
      const decisionsR1 = new HumanDecisionStore({ storePath: fx.decisionsPath });
      const rep1 = await opLogR1.reconcileOnStartup(
        createMultiNodeMergeStartupVerifier({
          processTree: treeR1,
          timeMachine: fx.timeMachine,
          humanDecisions: decisionsR1,
        }),
      );
      assert.equal(rep1.entries[0]!.outcome, 'reconciled_backfilled');
      assert.deepEqual(rep1.entries[0]!.backfilledViews, []);
      assert.equal(treeR1.listNodes().filter((n) => n.nodeRole === 'merge_commit').length, 1);
      assert.equal(decisionsR1.listDecisions().length, 1);

      let r2Writes = 0;
      const opLogR2 = new DurableOperationLog({
        logDir: fx.logDir,
        faultHooks: { afterPersist: () => (r2Writes += 1) },
      });
      const rep2 = await opLogR2.reconcileOnStartup(
        createMultiNodeMergeStartupVerifier({
          processTree: new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir }),
          timeMachine: fx.timeMachine,
          humanDecisions: new HumanDecisionStore({ storePath: fx.decisionsPath }),
        }),
      );
      assert.equal(r2Writes, 0);
      assert.equal(rep2.entries[0]!.outcome, 'already_settled');
    });
  });

  it('Multi-Node Merge concurrent human edit after crash locks target without rollback, blocks new commits until human unlock, and Guardrail 1 persist failure fails closed', async () => {
    await withTempDir('bp-s7-concurrent-failclosed-', async (tmpRoot) => {
      const fx = await setupMultiNodeMergeFixture(tmpRoot);

      // 1. Guardrail 1 persistence failure (`beforeRename` EIO) fails closed with 0 target mutations
      const origCover = fs.readFileSync(path.join(fx.targetDir, 'cover.txt'), 'utf8');
      const failingOpLog = new DurableOperationLog({
        logDir: path.join(tmpRoot, 'op-log-enospc'),
        faultHooks: {
          beforeRename: () => {
            throw new Error('ENOSPC_SIMULATED');
          },
        },
      });
      const failOrch = new MultiNodeMergeOrchestrator({
        stagingDir: path.join(tmpRoot, 'staging-enospc'),
        processTree: new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir }),
        timeMachine: fx.timeMachine,
        operationLog: failingOpLog,
        humanDecisions: new HumanDecisionStore({ storePath: fx.decisionsPath }),
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });
      const failPlan = await failOrch.planMultiNodeMerge({
        selectedNodeIds: [fx.nodeAId, fx.nodeBId],
        instruction: '保留 A 的封面和到达时间，取 B 的步行段和附录',
        targetBranchId: 'br_main',
      });
      await assert.rejects(
        () => failOrch.commitMultiNodeMerge(failPlan.mergeId, { humanConfirmed: true }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'PERSISTENCE_FAILED',
      );
      assert.equal(fs.readFileSync(path.join(fx.targetDir, 'cover.txt'), 'utf8'), origCover);
      assert.equal(failingOpLog.listIntents().length, 0);

      // 2. Concurrent human edit after crash -> NO blind rollback, target locked across 2 restarts
      const opLog1 = new DurableOperationLog({ logDir: fx.logDir });
      const orch1 = new MultiNodeMergeOrchestrator({
        stagingDir: fx.stagingDir,
        processTree: new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir }),
        timeMachine: fx.timeMachine,
        operationLog: opLog1,
        humanDecisions: new HumanDecisionStore({ storePath: fx.decisionsPath }),
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });
      const plan = await orch1.planMultiNodeMerge({
        selectedNodeIds: [fx.nodeAId, fx.nodeBId],
        instruction: '保留 A 的封面和到达时间，取 B 的步行段和附录',
        targetBranchId: 'br_main',
      });

      await assert.rejects(
        () =>
          orch1.commitMultiNodeMerge(plan.mergeId, {
            humanConfirmed: true,
            crashHook: (stage) => {
              if (stage === 'after_intent_saved') {
                throw new Error('CRASH_BEFORE_PUBLISH');
              }
            },
          }),
        /CRASH_BEFORE_PUBLISH/,
      );

      // Human directly edits cover.txt to V3 while host is crashed (neither Base nor Merged A+B)
      fs.writeFileSync(path.join(fx.targetDir, 'cover.txt'), 'HUMAN_LIVE_EDIT_V3\n');

      // Restart #1: detects concurrent edit -> indeterminate_locked, NO rollback, blocks new commits
      const opLogR1 = new DurableOperationLog({ logDir: fx.logDir });
      const verifierR1 = createMultiNodeMergeStartupVerifier({
        processTree: new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir }),
        timeMachine: fx.timeMachine,
        humanDecisions: new HumanDecisionStore({ storePath: fx.decisionsPath }),
      });
      const rep1 = await opLogR1.reconcileOnStartup(verifierR1);
      assert.equal(rep1.requiresHumanReview, true);
      assert.deepEqual(rep1.lockedTargets, [fx.targetDir]);
      assert.equal(rep1.entries[0]!.outcome, 'indeterminate_locked');
      assert.ok(rep1.entries[0]!.preservedCandidatePath);
      assert.equal(fs.existsSync(rep1.entries[0]!.preservedCandidatePath), true);

      // Human V3 edit preserved untouched — ZERO blind rollback!
      assert.equal(fs.readFileSync(path.join(fx.targetDir, 'cover.txt'), 'utf8'), 'HUMAN_LIVE_EDIT_V3\n');

      // New multi-node merge commit against locked targetDir MUST be rejected
      const orchR1 = new MultiNodeMergeOrchestrator({
        stagingDir: fx.stagingDir,
        processTree: new ProcessTreeStore({ storePath: fx.treePath, draftsDir: fx.draftsDir }),
        timeMachine: fx.timeMachine,
        operationLog: opLogR1,
        humanDecisions: new HumanDecisionStore({ storePath: fx.decisionsPath }),
        resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
      });
      const blockedRes = await orchR1.commitMultiNodeMerge(plan.mergeId, { humanConfirmed: true });
      assert.equal(blockedRes.status, 'rejected_target_locked');
      assert.equal(fs.readFileSync(path.join(fx.targetDir, 'cover.txt'), 'utf8'), 'HUMAN_LIVE_EDIT_V3\n');

      // Restart #2: lock persists with ZERO disk writes
      let r2Writes = 0;
      const opLogR2 = new DurableOperationLog({
        logDir: fx.logDir,
        faultHooks: { afterPersist: () => (r2Writes += 1) },
      });
      const rep2 = await opLogR2.reconcileOnStartup(verifierR1);
      assert.equal(r2Writes, 0);
      assert.equal(rep2.requiresHumanReview, true);
      assert.deepEqual(rep2.lockedTargets, [fx.targetDir]);

      // Human explicitly resolves and unlocks -> Restart #3 remains unlocked
      const unlock = opLogR2.unlockTargetAfterHumanResolution(
        fx.targetDir,
        'Human compared V3 against preserved merge bundle and resolved manually',
      );
      assert.equal(unlock.unlocked, true);

      const opLogR3 = new DurableOperationLog({ logDir: fx.logDir });
      const rep3 = await opLogR3.reconcileOnStartup(verifierR1);
      assert.equal(rep3.requiresHumanReview, false);
      assert.deepEqual(rep3.lockedTargets, []);
    });
  });

  it('Exploration Slot mid-clone crash (orphan .staging-*) & mid-clone revocation / RO downgrade fail closed and survive 2 restarts without ghost mounts or ID reuse', async () => {
    await withTempDir('bp-s7-slot-clone-crash-', async (tmpRoot) => {
      const slotsDir = path.join(tmpRoot, 'exploration-slots');
      const wsDir = path.join(tmpRoot, 'ws-source');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'plan.txt'), 'BASE_PLAN\n');

      let grantState: SharedFolderGrant = {
        id: 'grant_a',
        hostPath: wsDir,
        mountName: 'ProjectA',
        mode: 'rw',
        enabled: true,
        addedAt: 1_760_000_000_000,
      };
      let grantGen = 1;

      const mountTable1 = new DesiredMountTable({ homeDir: tmpRoot, initialGrantGeneration: grantGen });
      const mgr1 = new ExplorationSlotManager({
        slotsDir,
        mountTable: mountTable1,
        initialPolicy: { enabled: true, maxConcurrentSlots: 2 },
        resolveGrant: (id) => (id === grantState.id ? { ...grantState } : null),
        getGrantGeneration: () => grantGen,
      });

      // 1. Create healthy slot #1 (`dsh`)
      const slot1 = await mgr1.createExplorationSlot({
        sourceGrantId: grantState.id,
        baseNodeId: 'node_1',
        branchLabel: 'dsh-route',
        premise: 'Try direct route',
        assignedHarness: { agentId: 'dsh-1', harness: 'dsh', label: 'dsh' },
      });
      assert.equal(slot1.status, 'active');

      // 2. Simulate mid-clone I/O crash on slot #2 -> fails closed, cleans staging, frees concurrency budget
      await assert.rejects(
        () =>
          mgr1.createExplorationSlot({
            sourceGrantId: grantState.id,
            baseNodeId: 'node_1',
            branchLabel: 'crash-clone',
            premise: 'Will fail mid-clone',
            cloneDir: (_src, dst) => {
              fs.mkdirSync(dst, { recursive: true });
              fs.writeFileSync(path.join(dst, 'partial.tmp'), 'INCOMPLETE');
              throw new Error('SIMULATED_CLONE_IO_CRASH');
            },
          }),
        /SIMULATED_CLONE_IO_CRASH/,
      );
      assert.equal(mgr1.listSlots().length, 1);

      // 3. Simulate mid-clone grant mode downgrade (`rw -> ro`) before post-clone verification (Codex §1 P0)
      await assert.rejects(
        () =>
          mgr1.createExplorationSlot({
            sourceGrantId: grantState.id,
            baseNodeId: 'node_1',
            branchLabel: 'ro-downgrade-race',
            premise: 'Downgraded mid-clone',
            afterCloneBeforeVerifyHook: () => {
              grantState = { ...grantState, mode: 'ro' };
            },
          }),
        (err: unknown) =>
          err instanceof ExplorationSlotError && err.code === 'GRANT_REVOKED_DURING_CLONE',
      );
      // Restore grant to rw for next check
      grantState = { ...grantState, mode: 'rw' };

      // 4. Simulate mid-clone `revokeSlotsForGrant` race (advancing grantGeneration mid-clone)
      const retiredBeforeRace = mountTable1.getRetiredMountNames();
      assert.ok(retiredBeforeRace.length >= 2, 'Aborted mountNames must be permanently retired');

      await assert.rejects(
        () =>
          mgr1.createExplorationSlot({
            sourceGrantId: grantState.id,
            baseNodeId: 'node_1',
            branchLabel: 'revoke-race',
            premise: 'Revoked mid-clone',
            afterCloneBeforeVerifyHook: () => {
              grantGen += 1;
              mgr1.revokeSlotsForGrant(grantState.id, grantGen, 'revoked_mid_clone');
            },
          }),
        (err: unknown) =>
          err instanceof ExplorationSlotError && err.code === 'GRANT_REVOKED_DURING_CLONE',
      );
      // Both the in-flight slot AND slot1 were revoked & unmounted
      assert.equal(mgr1.listSlots().length, 0);
      assert.equal(mountTable1.getEntryBySlotId(slot1.slotId), null);

      // Drop an orphan `.staging-slot_sigkill99` directory simulating SIGKILL mid-clone
      const orphanStaging = path.join(slotsDir, '.staging-slot_sigkill99');
      fs.mkdirSync(path.join(orphanStaging, 'work'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(orphanStaging, 'work', 'half.txt'), 'ORPHAN');

      // Restart #1: auto-purges orphan `.staging-*`, preserves retiredMountNames, zero ghost mounts
      const mountTableR1 = new DesiredMountTable({ homeDir: tmpRoot, initialGrantGeneration: grantGen });
      const mgrR1 = new ExplorationSlotManager({
        slotsDir,
        mountTable: mountTableR1,
        resolveGrant: (id) => (id === grantState.id ? { ...grantState } : null),
        getGrantGeneration: () => grantGen,
      });

      assert.equal(fs.existsSync(orphanStaging), false, 'Orphan .staging-* must be purged on startup');
      assert.equal(mgrR1.listSlots().length, 0);
      assert.equal(mgrR1.getSlot(slot1.slotId)?.status, 'revoked');
      assert.equal(mountTableR1.getEntryBySlotId(slot1.slotId), null);

      // Retired mountName from slot1 MUST remain permanently retired across restarts!
      assert.throws(
        () =>
          mountTableR1.registerExploreSlot({
            mountName: slot1.mountName,
            hostPath: wsDir,
            slotId: 'slot_ghost_reuse',
          }),
        (err: unknown) => err instanceof MountTableError && err.code === 'RETIRED_MOUNT_NAME',
      );

      const registryBytesR1 = fs.readFileSync(path.join(slotsDir, 'registry.json'), 'utf8');

      // Restart #2: identical state & byte-identical registry.json
      const mountTableR2 = new DesiredMountTable({ homeDir: tmpRoot, initialGrantGeneration: grantGen });
      const mgrR2 = new ExplorationSlotManager({
        slotsDir,
        mountTable: mountTableR2,
        resolveGrant: (id) => (id === grantState.id ? { ...grantState } : null),
        getGrantGeneration: () => grantGen,
      });
      assert.equal(mgrR2.listSlots().length, 0);
      assert.equal(mgrR2.getSlot(slot1.slotId)?.status, 'revoked');
      assert.deepEqual(mountTableR2.getRetiredMountNames(), mountTableR1.getRetiredMountNames());
      assert.equal(fs.readFileSync(path.join(slotsDir, 'registry.json'), 'utf8'), registryBytesR1);
    });
  });

  it('Exploration Slot revocation/release/expiry interruptions across restarts & monotonic generation guardrails prevent stale resurrection', async () => {
    await withTempDir('bp-s7-slot-revoke-restart-', async (tmpRoot) => {
      const slotsDir = path.join(tmpRoot, 'exploration-slots');
      const wsA = path.join(tmpRoot, 'ws-a');
      const wsB = path.join(tmpRoot, 'ws-b');
      const wsC = path.join(tmpRoot, 'ws-c');
      fs.mkdirSync(wsA, { recursive: true });
      fs.mkdirSync(wsB, { recursive: true });
      fs.mkdirSync(wsC, { recursive: true });
      fs.writeFileSync(path.join(wsA, 'a.txt'), 'A_BASE\n');
      fs.writeFileSync(path.join(wsB, 'b.txt'), 'B_BASE\n');
      fs.writeFileSync(path.join(wsC, 'c.txt'), 'C_BASE\n');

      let nowMs = 1_760_000_000_000;
      const grants = new Map<string, SharedFolderGrant>([
        ['grant_a', { id: 'grant_a', hostPath: wsA, mountName: 'WsA', mode: 'rw', enabled: true, addedAt: nowMs }],
        ['grant_b', { id: 'grant_b', hostPath: wsB, mountName: 'WsB', mode: 'rw', enabled: true, addedAt: nowMs }],
        ['grant_c', { id: 'grant_c', hostPath: wsC, mountName: 'WsC', mode: 'rw', enabled: true, addedAt: nowMs }],
      ]);

      const mountTable1 = new DesiredMountTable({ homeDir: tmpRoot });
      const mgr1 = new ExplorationSlotManager({
        slotsDir,
        mountTable: mountTable1,
        initialPolicy: { enabled: true, maxConcurrentSlots: 4 },
        resolveGrant: (id) => {
          const g = grants.get(id);
          return g ? { ...g } : null;
        },
        now: () => nowMs,
      });

      // Create 3 concurrent active slots across 3 grants + seal checkpoint on slotA & slotB
      const slotA = await mgr1.createExplorationSlot({
        sourceGrantId: 'grant_a',
        baseNodeId: 'node_1',
        branchLabel: 'slot-a',
        premise: 'Grant A exploration',
        assignedHarness: { agentId: 'dsh-1', harness: 'dsh', label: 'dsh' },
        ttlMs: 60_000,
      });
      const slotB = await mgr1.createExplorationSlot({
        sourceGrantId: 'grant_b',
        baseNodeId: 'node_1',
        branchLabel: 'slot-b',
        premise: 'Grant B exploration',
        assignedHarness: { agentId: 'cc-1', harness: 'claude-code', label: 'claude-code' },
        ttlMs: 60_000,
      });
      const slotC = await mgr1.createExplorationSlot({
        sourceGrantId: 'grant_c',
        baseNodeId: 'node_1',
        branchLabel: 'slot-c-short-ttl',
        premise: 'Grant C short-TTL exploration',
        assignedHarness: { agentId: 'codex-1', harness: 'codex', label: 'codex' },
        ttlMs: 5_000,
      });

      fs.writeFileSync(path.join(mgr1.getSlotHostDir(slotA.slotId)!, 'a.txt'), 'A_MODIFIED\n');
      const sealA = await mgr1.sealSlotCheckpoint(slotA.slotId, 'Sealed A before crash');
      assert.equal(sealA.diff.modified.includes('a.txt'), true);

      fs.writeFileSync(path.join(mgr1.getSlotHostDir(slotB.slotId)!, 'b.txt'), 'B_MODIFIED\n');
      const sealB = await mgr1.sealSlotCheckpoint(slotB.slotId, 'Sealed B before release');

      // Explicit release of slotB with workdir removal: sealed checkpoint MUST remain preserved!
      const genBeforeRelease = mountTable1.getMountGeneration();
      const releaseB = mgr1.releaseSlot(slotB.slotId, 'completed_and_sealed', { removeWorkDir: true });
      assert.equal(releaseB.slot.status, 'released');
      assert.equal(releaseB.slot.lastSealedNodeId, sealB.checkpointId);
      assert.ok(releaseB.mountGeneration > genBeforeRelease);
      assert.equal(mountTable1.getEntryBySlotId(slotB.slotId), null);

      // Verify DesiredMountTable rejects stale pre-release mountGeneration ACK (no out-of-order resurrection!)
      const ackCurrent = mountTable1.applyRemoteAck(releaseB.mountGeneration);
      assert.equal(ackCurrent.accepted, true);
      const staleAck = mountTable1.applyRemoteAck(genBeforeRelease);
      assert.equal(staleAck.accepted, false);
      assert.equal(staleAck.stale, true);
      assert.equal(mountTable1.shouldApplyGeneration(genBeforeRelease), false);

      // Simulate host crash while:
      // - grant_a was disabled before restart (interrupted revocation)
      // - slotC lease TTL expired while host was down
      grants.set('grant_a', { ...grants.get('grant_a')!, enabled: false });
      nowMs += 10_000; // past slotC's 5_000ms TTL

      // Restart #1: auto-revokes slotA, auto-expires slotC, preserves slotB sealed checkpoint, zero ghost mounts!
      const mountTableR1 = new DesiredMountTable({ homeDir: tmpRoot });
      const mgrR1 = new ExplorationSlotManager({
        slotsDir,
        mountTable: mountTableR1,
        resolveGrant: (id) => {
          const g = grants.get(id);
          return g ? { ...g } : null;
        },
        now: () => nowMs,
      });

      assert.equal(mgrR1.getSlot(slotA.slotId)?.status, 'revoked');
      assert.equal(mgrR1.getSlot(slotA.slotId)?.releaseReason, 'source_grant_unavailable_on_restart');
      assert.equal(mgrR1.validateSlotLease(slotA.slotId, slotA.slotLeaseId).valid, false);
      assert.equal(mountTableR1.getEntryBySlotId(slotA.slotId), null);

      assert.equal(mgrR1.getSlot(slotC.slotId)?.status, 'expired');
      assert.equal(mgrR1.getSlot(slotC.slotId)?.releaseReason, 'lease_ttl_expired_on_restart');
      assert.equal(mgrR1.validateSlotLease(slotC.slotId, slotC.slotLeaseId).valid, false);
      assert.equal(mountTableR1.getEntryBySlotId(slotC.slotId), null);

      assert.equal(mgrR1.getSlot(slotB.slotId)?.status, 'released');
      assert.equal(mgrR1.listSlots().length, 0);

      // Both sealed checkpoint directories survived release & revocation across restart
      const sealedDirA = mgrR1.getSealedCheckpointDir(slotA.slotId, sealA.checkpointId);
      const sealedDirB = mgrR1.getSealedCheckpointDir(slotB.slotId, sealB.checkpointId);
      assert.ok(sealedDirA && fs.readFileSync(path.join(sealedDirA, 'a.txt'), 'utf8') === 'A_MODIFIED\n');
      assert.ok(sealedDirB && fs.readFileSync(path.join(sealedDirB, 'b.txt'), 'utf8') === 'B_MODIFIED\n');

      // All three retired mountNames cannot be reused
      for (const retiredName of [slotA.mountName, slotB.mountName, slotC.mountName]) {
        assert.throws(
          () =>
            mountTableR1.registerExploreSlot({
              mountName: retiredName,
              hostPath: wsB,
              slotId: `reuse_${retiredName}`,
            }),
          (err: unknown) => err instanceof MountTableError && err.code === 'RETIRED_MOUNT_NAME',
        );
      }

      const regBytesR1 = fs.readFileSync(path.join(slotsDir, 'registry.json'), 'utf8');

      // Restart #2: 100% identical state and byte-identical registry.json
      const mountTableR2 = new DesiredMountTable({ homeDir: tmpRoot });
      const mgrR2 = new ExplorationSlotManager({
        slotsDir,
        mountTable: mountTableR2,
        resolveGrant: (id) => {
          const g = grants.get(id);
          return g ? { ...g } : null;
        },
        now: () => nowMs,
      });
      assert.equal(mgrR2.listSlots().length, 0);
      assert.equal(mgrR2.getSlot(slotA.slotId)?.status, 'revoked');
      assert.equal(mgrR2.getSlot(slotB.slotId)?.status, 'released');
      assert.equal(mgrR2.getSlot(slotC.slotId)?.status, 'expired');
      assert.equal(fs.readFileSync(path.join(slotsDir, 'registry.json'), 'utf8'), regBytesR1);

      // Bonus: Active slot whose hostSlotDir was replaced with a symlink while down -> fails closed on restart!
      const slotD = await mgrR2.createExplorationSlot({
        sourceGrantId: 'grant_b',
        baseNodeId: 'node_2',
        branchLabel: 'slot-d-tampered',
        premise: 'Active slot tampered while down',
      });
      const slotDWork = mgrR2.getSlotHostDir(slotD.slotId)!;
      fs.rmSync(slotDWork, { recursive: true, force: true });
      fs.symlinkSync(wsA, slotDWork);

      const mountTableR3 = new DesiredMountTable({ homeDir: tmpRoot });
      const mgrR3 = new ExplorationSlotManager({
        slotsDir,
        mountTable: mountTableR3,
        resolveGrant: (id) => {
          const g = grants.get(id);
          return g ? { ...g } : null;
        },
        now: () => nowMs,
      });
      assert.equal(mgrR3.getSlot(slotD.slotId)?.status, 'revoked');
      assert.equal(mgrR3.getSlot(slotD.slotId)?.releaseReason, 'slot_dir_invalid_on_restart');
      assert.equal(mountTableR3.getEntryBySlotId(slotD.slotId), null);
    });
  });
});
