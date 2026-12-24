/**
 * Stage 7.3 Final Acceptance Gate — All 7 Codex Independent Review Counterexamples
 * (`docs/engineering/TREE_STEWARD_REVIEW.md` §2, §3 & Appendix §1–§4):
 *
 * 1. P0-1 `late-save` + Immutable Frozen Candidate + Single-Use `approvalToken`
 *    (previewed `reviewed` bytes frozen in unmounted 0o500/0o400 staging; post-verify
 *    `late save` in writable `output/` is NEVER committed; wrong/stale token returns
 *    `rejected_approval_stale`; mutating file selection / conflict choice invalidates token).
 * 2. P0-2 `decision` Retraction (pre-slot retraction yields 0 constraints in `MERGE_BRIEF.md`
 *    & `mandatoryConstraints`; post-verify retraction fails closed with `rejected_approval_stale`
 *    + readable `plan.staleReasons`).
 * 3. P0-3 `restart` Desktop App Startup Recovery (`CollabLandingService` unified directory-bundle
 *    reconciler after `after_publish_before_tree` crash -> Restart #1 unlocks & reconciles;
 *    Restart #2 is 100% idempotent with byte-identical stores; corrupt manifest fails closed
 *    and directory lock covers child file paths while sparing unrelated siblings).
 * 4. P0-4 `liveCheck` Async Concurrency & Task Budget Reservation (`maxConcurrentSlots: 1,
 *    maxBranchesPerTask: 1` with `verifyLiveContext: async () => true` -> strictly 1 created,
 *    1 `CONCURRENT_SLOT_LIMIT_EXCEEDED`; failed `before_prepare` returns reservation cleanly).
 * 5. P0-5 `after TTL` Safe Post-Expiry Sealing & Real Workdir `hasUncommittedChanges`
 *    (`now += 1001` expired slot still seals `'edited'` bytes safely without remounting into
 *    `DesiredMountTable`; `hasUncommittedChanges` accurately inspects real directory vs baseline).
 * 6. P1-1 `unchanged` + `context-change` + UI >16 Diffs Toggle & No-Op Toast Distinction
 *    (0-change output sets `noEffectiveChanges: true, readyForHumanConfirm: false`; mutating
 *    unrelated context file `theme.json` after verify returns `rejected_dependency_drifted`;
 *    `glass.html`/`glass.js` expose >16 diffs toggle, status alerts, `approvalToken` pass-through,
 *    no-op toast separation, zero unsafe HTML/`window.blur`/`window.confirm`, 5-button topbar,
 *    and `dist/ui === src/ui` byte parity).
 * 7. P1-2 6-Snapshot Protected Retention + Bidirectional `chk_* <-> snap_*` Alias +
 *    `findLowestCommonAncestorDetailed` + Q4 `Reconciling` Blocking & `FLOOR_EPOCH_CHANGED`.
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
  MultiNodeMergeOrchestrator,
  ProcessTreeStore,
} from '@batonpass/core';
import {
  GUEST_CALL_METHODS,
  type AgentSessionIdentity,
  type SharedFolderGrant,
  type VmLifecycleState,
  type VmTimelineCheckpoint,
} from '@batonpass/protocol';
import { CollabLandingService } from '../src/main/collab-landing-service.js';
import { VmAgentController } from '../src/main/vm-agent-controller.js';
import { VmGuestCallRouter } from '../src/main/vm-guest-call-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const uiDir = path.join(repoRoot, 'apps', 'batonpass', 'src', 'ui');
const distUiDir = path.join(repoRoot, 'apps', 'batonpass', 'dist', 'ui');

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
    // ignore cleanup prep errors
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

function createSalonFolder(root: string, name: string, planText: string, room = 'B'): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'plan.md'), planText, 'utf8');
  fs.writeFileSync(path.join(dir, 'theme.json'), JSON.stringify({ room }), 'utf8');
  return dir;
}

function makeCheckpoint(seq: number, label: string): VmTimelineCheckpoint {
  return {
    checkpointId: `cp_${seq}_${crypto.randomBytes(3).toString('hex')}`,
    seq,
    timestamp: 1_767_000_000_000 + seq * 1000,
    label,
    trigger: 'manual',
    sharedFolderSnapshots: [
      {
        grantId: 'grant-lca',
        mountName: 'salon',
        guestPath: '/Volumes/My Shared Files/salon',
        snapshotId: `snap_${seq}_${crypto.randomBytes(3).toString('hex')}`,
        fileCount: 2,
        method: 'copy_fallback',
      },
    ],
    changedFileCount: 1,
  };
}

// ===========================================================================
// 1. P0-1 `late-save` + Immutable Frozen Candidate + Single-Use `approvalToken`
// ===========================================================================

describe('Stage 7.3 Codex Gate 1 — P0-1 late-save, frozen candidate & approvalToken', () => {
  it('commits strictly the frozen reviewed bytes (never late-save in writable output/), rejects wrong/stale token, and invalidates token on selection change', async () => {
    const root = makeTempDir('bp-codex-p01-latesave-');
    const target = createSalonFolder(root, 'target', 'base');
    const stateDir = path.join(root, 'state');
    const app = new CollabLandingService({ stateDir });
    await app.waitForStartupReconcile();

    const orchestrator = new MultiNodeMergeOrchestrator({
      humanDecisions: app.humanDecisionStore,
      stagingDir: path.join(root, 'staging'),
      operationLog: app.operationLog,
    });

    const planned = await orchestrator.planMultiNodeMerge({
      selectedNodeIds: ['A', 'B'],
      targetHostPath: target,
      mergeMode: 'agent_semantic',
      instruction: 'Combine two drafts',
      snapshotDirOverrides: {
        base: createSalonFolder(root, 'base', 'base'),
        A: createSalonFolder(root, 'a', 'draft A'),
        B: createSalonFolder(root, 'b', 'draft B'),
      },
    });

    orchestrator.openAgentMergeSlot(planned.mergeId);
    const outDir = orchestrator.getAgentMergeSlotHostPaths(planned.mergeId)!.outputDir;
    fs.writeFileSync(path.join(outDir, 'plan.md'), 'reviewed', 'utf8');

    const verified = orchestrator.verifyAgentMergeOutput(planned.mergeId);
    assert.equal(verified.readyForHumanConfirm, true);
    const validToken = verified.plan.approvalToken ?? verified.slot.approvalToken;
    assert.ok(validToken && validToken.length >= 8, 'Expected single-use approvalToken on verify');
    const revAfterVerify = verified.plan.planRevision ?? 0;

    // Wrong approvalToken MUST be rejected without mutating target!
    const wrongTokenRes = await orchestrator.commitMultiNodeMerge(planned.mergeId, {
      humanConfirmed: true,
      approvalToken: 'tok_wrong_stale_value',
    });
    assert.equal(wrongTokenRes.status, 'rejected_approval_stale');
    assert.equal(fs.readFileSync(path.join(target, 'plan.md'), 'utf8'), 'base');

    // Simulate Codex Appendix §2 `late-save`: editor overwrites writable `output/plan.md` AFTER verify!
    fs.writeFileSync(path.join(outDir, 'plan.md'), 'late save', 'utf8');

    // Commit using the verified single-use token MUST write strictly the frozen `reviewed` bytes!
    const committed = await orchestrator.commitMultiNodeMerge(planned.mergeId, {
      humanConfirmed: true,
      approvalToken: validToken,
    });
    assert.equal(committed.status, 'committed');
    assert.equal(committed.readbackVerified, true);
    assert.equal(
      fs.readFileSync(path.join(target, 'plan.md'), 'utf8'),
      'reviewed',
      'Live target MUST receive frozen "reviewed" bytes, NEVER unreviewed "late save"',
    );

    // Separate plan: modifying file selection via `toggleFileSelection` MUST invalidate `approvalToken` & bump `planRevision`
    const target2 = createSalonFolder(root, 'target2', 'base');
    const planned2 = await orchestrator.planMultiNodeMerge({
      selectedNodeIds: ['A', 'B'],
      targetHostPath: target2,
      mergeMode: 'agent_semantic',
      instruction: 'Combine drafts for selection invalidation test',
      snapshotDirOverrides: {
        base: createSalonFolder(root, 'base2', 'base'),
        A: createSalonFolder(root, 'a2', 'draft A'),
        B: createSalonFolder(root, 'b2', 'draft B'),
      },
    });
    orchestrator.openAgentMergeSlot(planned2.mergeId);
    const outDir2 = orchestrator.getAgentMergeSlotHostPaths(planned2.mergeId)!.outputDir;
    fs.writeFileSync(path.join(outDir2, 'plan.md'), 'reviewed-v2', 'utf8');
    const v2 = orchestrator.verifyAgentMergeOutput(planned2.mergeId);
    const oldToken2 = v2.plan.approvalToken!;
    assert.ok(oldToken2);
    const revBeforeToggle = v2.plan.planRevision ?? revAfterVerify;

    const toggled = orchestrator.toggleFileSelection(planned2.mergeId, 'plan.md', false);
    assert.notEqual(
      toggled.approvalToken,
      oldToken2,
      'toggleFileSelection MUST invalidate old approvalToken (rotating or clearing it)',
    );
    assert.ok((toggled.planRevision ?? 0) > revBeforeToggle, 'toggleFileSelection MUST increment planRevision');
    const retoggled = orchestrator.toggleFileSelection(planned2.mergeId, 'plan.md', true);
    assert.notEqual(retoggled.approvalToken, oldToken2);

    const staleAfterToggle = await orchestrator.commitMultiNodeMerge(planned2.mergeId, {
      humanConfirmed: true,
      approvalToken: oldToken2,
    });
    assert.equal(staleAfterToggle.status, 'rejected_approval_stale');
    assert.equal(fs.readFileSync(path.join(target2, 'plan.md'), 'utf8'), 'base');
  });
});

// ===========================================================================
// 2. P0-2 `decision` Retraction (Pre-Slot & Post-Verify)
// ===========================================================================

describe('Stage 7.3 Codex Gate 2 — P0-2 retracted human decision never resurrects', () => {
  it('omits retracted decisions from MERGE_BRIEF.md & mandatoryConstraints, and rejects post-verify retraction with staleReasons', async () => {
    const root = makeTempDir('bp-codex-p02-decision-');
    const target = createSalonFolder(root, 'target', 'base');
    const stateDir = path.join(root, 'state');
    const app = new CollabLandingService({ stateDir });
    await app.waitForStartupReconcile();
    const decisions = app.humanDecisionStore;

    // 1. Codex Appendix §2 `decision` verbatim reproduction: retract BEFORE openAgentMergeSlot
    const rec1 = decisions.recordDecision({
      source: 'human_ask',
      provenance: 'human_verified',
      status: 'confirmed',
      branchId: MAIN_BRANCH_ID,
      summary: 'Use room B',
    });

    const orchestrator = new MultiNodeMergeOrchestrator({
      humanDecisions: decisions,
      stagingDir: path.join(root, 'staging'),
      operationLog: app.operationLog,
    });

    const planned1 = await orchestrator.planMultiNodeMerge({
      selectedNodeIds: ['A', 'B'],
      targetHostPath: target,
      mergeMode: 'agent_semantic',
      instruction: 'Combine two drafts',
      snapshotDirOverrides: {
        base: createSalonFolder(root, 'base', 'base'),
        A: createSalonFolder(root, 'a', 'draft A'),
        B: createSalonFolder(root, 'b', 'draft B'),
      },
    });

    decisions.retractDecision(rec1.decisionId);
    const activeAfterRetract = decisions.getActiveForBranch(MAIN_BRANCH_ID, { verifiedOnly: true });
    assert.equal(activeAfterRetract.length, 0);

    const slotView1 = orchestrator.openAgentMergeSlot(planned1.mergeId);
    assert.equal(
      slotView1.mandatoryConstraints.length,
      0,
      'Retracted human decision MUST NOT resurrect into mandatoryConstraints',
    );
    const briefPath1 = orchestrator.getAgentMergeSlotHostPaths(planned1.mergeId)!.briefFilePath;
    const briefText1 = fs.readFileSync(briefPath1, 'utf8');
    assert.equal(
      briefText1.includes('Use room B'),
      false,
      'Retracted human decision MUST NOT appear in MERGE_BRIEF.md',
    );

    // 2. Post-verify retraction: retract AFTER verifyAgentMergeOutput -> commit MUST fail closed!
    const target2 = createSalonFolder(root, 'target2', 'base');
    const rec2 = decisions.recordDecision({
      source: 'human_ask',
      provenance: 'human_verified',
      status: 'confirmed',
      branchId: MAIN_BRANCH_ID,
      summary: 'Fixed theater seating only',
    });

    const planned2 = await orchestrator.planMultiNodeMerge({
      selectedNodeIds: ['A', 'B'],
      targetHostPath: target2,
      mergeMode: 'agent_semantic',
      instruction: 'Combine drafts with active decision',
      snapshotDirOverrides: {
        base: createSalonFolder(root, 'base2', 'base'),
        A: createSalonFolder(root, 'a2', 'draft A'),
        B: createSalonFolder(root, 'b2', 'draft B'),
      },
    });
    const slotView2 = orchestrator.openAgentMergeSlot(planned2.mergeId);
    assert.equal(slotView2.mandatoryConstraints.length, 1);

    const outDir2 = orchestrator.getAgentMergeSlotHostPaths(planned2.mergeId)!.outputDir;
    fs.writeFileSync(path.join(outDir2, 'plan.md'), 'reviewed with theater seating', 'utf8');
    const verified2 = orchestrator.verifyAgentMergeOutput(planned2.mergeId);
    assert.equal(verified2.readyForHumanConfirm, true);
    const token2 = verified2.plan.approvalToken!;

    // Human retracts decision AFTER preview/verify!
    decisions.retractDecision(rec2.decisionId);

    const commitRes2 = await orchestrator.commitMultiNodeMerge(planned2.mergeId, {
      humanConfirmed: true,
      approvalToken: token2,
    });
    assert.equal(commitRes2.status, 'rejected_approval_stale');
    assert.ok(
      (commitRes2.plan.staleReasons?.length ?? 0) > 0,
      'Post-verify decision retraction MUST populate readable plan.staleReasons',
    );
    assert.equal(fs.readFileSync(path.join(target2, 'plan.md'), 'utf8'), 'base');
  });
});

// ===========================================================================
// 3. P0-3 `restart` Desktop App Startup Recovery (`CollabLandingService`)
// ===========================================================================

describe('Stage 7.3 Codex Gate 3 — P0-3 CollabLandingService startup recovery & dir↔child locking', () => {
  it('reconciles directory-bundle multi-node merge after crash across 2 idempotent restarts, and fails closed on corrupt manifest with dir↔child lock coverage', async () => {
    const root = makeTempDir('bp-codex-p03-restart-');
    const target = createSalonFolder(root, 'target', 'base');
    const stateDir = path.join(root, 'state');

    const app = new CollabLandingService({ stateDir });
    await app.waitForStartupReconcile();

    const orchestrator = new MultiNodeMergeOrchestrator({
      humanDecisions: app.humanDecisionStore,
      stagingDir: path.join(root, 'staging'),
      operationLog: app.operationLog,
    });

    const planned = await orchestrator.planMultiNodeMerge({
      selectedNodeIds: ['A', 'B'],
      targetHostPath: target,
      mergeMode: 'agent_semantic',
      instruction: 'Combine two drafts',
      snapshotDirOverrides: {
        base: createSalonFolder(root, 'base', 'base'),
        A: createSalonFolder(root, 'a', 'draft A'),
        B: createSalonFolder(root, 'b', 'draft B'),
      },
    });
    orchestrator.openAgentMergeSlot(planned.mergeId);
    const outDir = orchestrator.getAgentMergeSlotHostPaths(planned.mergeId)!.outputDir;
    fs.writeFileSync(path.join(outDir, 'plan.md'), 'reviewed', 'utf8');
    const verified = orchestrator.verifyAgentMergeOutput(planned.mergeId);
    assert.equal(verified.readyForHumanConfirm, true);

    // Inject Codex Appendix §2 `restart` crash right after publish, before tree/decision/reconcile!
    await assert.rejects(
      () =>
        orchestrator.commitMultiNodeMerge(planned.mergeId, {
          humanConfirmed: true,
          approvalToken: verified.plan.approvalToken,
          crashHook(stage) {
            if (stage === 'after_publish_before_tree') {
              throw new Error('test interruption');
            }
          },
        }),
      /test interruption/,
    );
    assert.equal(fs.readFileSync(path.join(target, 'plan.md'), 'utf8'), 'reviewed');

    // Restart #1: brand-new CollabLandingService (NO external orchestrator passed!) MUST reconcile cleanly!
    const next1 = new CollabLandingService({ stateDir });
    await next1.waitForStartupReconcile();
    assert.equal(next1.operationLog.isTargetLocked(target), false);
    assert.equal(next1.operationLog.isTargetLocked(path.join(target, 'plan.md')), false);
    const intents1 = next1.operationLog.listIntents();
    assert.equal(intents1.length, 1);
    assert.equal(intents1[0]!.status, 'reconciled');
    assert.equal(fs.readFileSync(path.join(target, 'plan.md'), 'utf8'), 'reviewed');

    const treeNodesAfter1 = next1.processTree.toSanitizedState().nodes;
    const mergeNodesAfter1 = treeNodesAfter1.filter((n) => n.nodeRole === 'merge_commit');
    assert.equal(mergeNodesAfter1.length, 1, 'Restart #1 MUST backfill exactly 1 merge commit node');

    const opLogDir = path.join(stateDir, 'operation-log');
    const opLogFileName = fs
      .readdirSync(opLogDir)
      .find((f) => f.endsWith('.json') && !f.startsWith('.'));
    assert.ok(opLogFileName, 'Expected persisted operation-log JSON file inside stateDir/operation-log');
    const opLogPath = path.join(opLogDir, opLogFileName);
    const treePath = path.join(stateDir, 'process-tree.json');
    const decisionsPath = path.join(stateDir, 'human-decisions.json');
    const hash1Op = sha256File(opLogPath);
    const hash1Tree = sha256File(treePath);
    const hash1Dec = sha256File(decisionsPath);

    // Restart #2: MUST be 100% idempotent with ZERO duplicate nodes & byte-identical JSON files!
    const next2 = new CollabLandingService({ stateDir });
    await next2.waitForStartupReconcile();
    assert.equal(next2.operationLog.isTargetLocked(target), false);
    const mergeNodesAfter2 = next2.processTree
      .toSanitizedState()
      .nodes.filter((n) => n.nodeRole === 'merge_commit');
    assert.equal(mergeNodesAfter2.length, 1, 'Restart #2 MUST produce ZERO duplicate merge nodes');
    assert.equal(sha256File(opLogPath), hash1Op, 'operation-log.json MUST be byte-identical across Restart #2');
    assert.equal(sha256File(treePath), hash1Tree, 'process-tree.json MUST be byte-identical across Restart #2');
    assert.equal(sha256File(decisionsPath), hash1Dec, 'human-decisions.json MUST be byte-identical across Restart #2');

    // Counterexample 3b: Corrupt bundle manifest after crash -> fail-closed `indeterminate_locked` + dir↔child lock!
    const rootBad = makeTempDir('bp-codex-p03-corrupt-');
    const targetBad = createSalonFolder(rootBad, 'target', 'base');
    const siblingDir = createSalonFolder(rootBad, 'sibling', 'untouched');
    const stateDirBad = path.join(rootBad, 'state');
    const appBad = new CollabLandingService({ stateDir: stateDirBad });
    await appBad.waitForStartupReconcile();
    const orchBad = new MultiNodeMergeOrchestrator({
      humanDecisions: appBad.humanDecisionStore,
      stagingDir: path.join(rootBad, 'staging'),
      operationLog: appBad.operationLog,
    });
    const planBad = await orchBad.planMultiNodeMerge({
      selectedNodeIds: ['A', 'B'],
      targetHostPath: targetBad,
      mergeMode: 'agent_semantic',
      instruction: 'Combine drafts before manifest corruption',
      snapshotDirOverrides: {
        base: createSalonFolder(rootBad, 'base', 'base'),
        A: createSalonFolder(rootBad, 'a', 'draft A'),
        B: createSalonFolder(rootBad, 'b', 'draft B'),
      },
    });
    orchBad.openAgentMergeSlot(planBad.mergeId);
    fs.writeFileSync(
      path.join(orchBad.getAgentMergeSlotHostPaths(planBad.mergeId)!.outputDir, 'plan.md'),
      'reviewed-bad',
      'utf8',
    );
    const vBad = orchBad.verifyAgentMergeOutput(planBad.mergeId);
    await assert.rejects(
      () =>
        orchBad.commitMultiNodeMerge(planBad.mergeId, {
          humanConfirmed: true,
          approvalToken: vBad.plan.approvalToken,
          crashHook(stage) {
            if (stage === 'after_publish_before_tree') throw new Error('corrupt crash');
          },
        }),
      /corrupt crash/,
    );

    // Corrupt bundle-manifest.json inside the intent's candidatePath directory
    const pendingIntent = appBad.operationLog.listIntents()[0]!;
    const bundleDir = pendingIntent.candidatePath!;
    const manifestFile = fs.existsSync(path.join(bundleDir, 'bundle-manifest.json'))
      ? path.join(bundleDir, 'bundle-manifest.json')
      : path.join(bundleDir, 'manifest.json');
    fs.writeFileSync(manifestFile, '{corrupted json', 'utf8');

    const recoveredBad = new CollabLandingService({ stateDir: stateDirBad });
    await recoveredBad.waitForStartupReconcile();
    assert.equal(recoveredBad.operationLog.listIntents()[0]!.status, 'indeterminate_locked');
    assert.equal(recoveredBad.operationLog.isTargetLocked(targetBad), true);
    assert.equal(
      recoveredBad.operationLog.isTargetLocked(path.join(targetBad, 'plan.md')),
      true,
      'Locked directory MUST also lock child file paths',
    );
    assert.equal(
      recoveredBad.operationLog.isTargetLocked(path.join(siblingDir, 'plan.md')),
      false,
      'Unrelated sibling directory MUST NOT be locked',
    );
  });
});

// ===========================================================================
// 4. P0-4 `liveCheck` Async Concurrency & Task Budget Reservation
// ===========================================================================

describe('Stage 7.3 Codex Gate 4 — P0-4 atomic concurrency & task budget reservation', () => {
  it('enforces maxConcurrentSlots=1 and maxBranchesPerTask=1 across both sync and async verifyLiveContext, and releases reservation on early failure', async () => {
    const root = makeTempDir('bp-codex-p04-livecheck-');
    const src = path.join(root, 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'test.txt'), 'base', 'utf8');
    const now = 1_700_000_000_000;
    const grant: SharedFolderGrant = {
      id: 'g1',
      mountName: 'Work',
      hostPath: src,
      mode: 'rw',
      enabled: true,
      addedAt: now,
    };

    for (const check of [false, true]) {
      const slotsDir = path.join(root, `slots-${check}`);
      const slots = new ExplorationSlotManager({
        slotsDir,
        mountTable: new DesiredMountTable({ homeDir: root }),
        resolveGrant: () => grant,
        now: () => now,
        initialPolicy: { enabled: true, maxConcurrentSlots: 1, maxBranchesPerTask: 1 },
        cloneDir: (a, b) => {
          fs.cpSync(a, b, { recursive: true });
          return 'copy_fallback';
        },
      });

      const create = () =>
        slots.createExplorationSlot({
          sourceGrantId: 'g1',
          baseNodeId: 'n1',
          taskId: 't1',
          branchLabel: 'draft',
          premise: 'room B',
          ttlMs: 1000,
          ...(check
            ? {
                verifyLiveContext: async () => {
                  await new Promise((r) => setTimeout(r, 15));
                  return true;
                },
              }
            : {}),
        });

      const results = await Promise.allSettled([create(), create()]);
      const summary = results.map((r) =>
        r.status === 'fulfilled'
          ? 'created'
          : (r.reason as { code?: string })?.code ?? String(r.reason),
      );
      assert.deepEqual(
        summary,
        ['created', 'CONCURRENT_SLOT_LIMIT_EXCEEDED'],
        `liveCheck=${check} MUST allow strictly 1 slot and reject the 2nd with CONCURRENT_SLOT_LIMIT_EXCEEDED`,
      );
    }

    // Verify failed `before_prepare` returns the reservation cleanly so the next call succeeds
    const slotsFail = new ExplorationSlotManager({
      slotsDir: path.join(root, 'slots-release-on-fail'),
      mountTable: new DesiredMountTable({ homeDir: root }),
      resolveGrant: () => grant,
      now: () => now,
      initialPolicy: { enabled: true, maxConcurrentSlots: 1, maxBranchesPerTask: 1 },
      cloneDir: (a, b) => {
        fs.cpSync(a, b, { recursive: true });
        return 'copy_fallback';
      },
    });
    await assert.rejects(() =>
      slotsFail.createExplorationSlot({
        sourceGrantId: 'g1',
        baseNodeId: 'n1',
        taskId: 't-fail',
        branchLabel: 'aborted',
        premise: 'fail before_prepare',
        verifyLiveContext: async (stage) => stage !== 'before_prepare',
      }),
    );
    const recovered = await slotsFail.createExplorationSlot({
      sourceGrantId: 'g1',
      baseNodeId: 'n1',
      taskId: 't-fail',
      branchLabel: 'retry-ok',
      premise: 'reservation returned cleanly',
    });
    assert.ok(recovered.slotId);
  });
});

// ===========================================================================
// 5. P0-5 `after TTL` Safe Post-Expiry Sealing & Real `hasUncommittedChanges`
// ===========================================================================

describe('Stage 7.3 Codex Gate 5 — P0-5 post-expiry safe seal & real workdir cleanliness check', () => {
  it('safely seals edited workdir after TTL expiration without remounting, and accurately detects uncommitted changes', async () => {
    const root = makeTempDir('bp-codex-p05-ttl-');
    const src = path.join(root, 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'test.txt'), 'base', 'utf8');
    let now = 1_700_000_000_000;
    const grant: SharedFolderGrant = {
      id: 'g1',
      mountName: 'Work',
      hostPath: src,
      mode: 'rw',
      enabled: true,
      addedAt: now,
    };
    const mountTable = new DesiredMountTable({ homeDir: root, now: () => now });
    const slots = new ExplorationSlotManager({
      slotsDir: path.join(root, 'slots'),
      mountTable,
      resolveGrant: () => grant,
      now: () => now,
      initialPolicy: { enabled: true, maxConcurrentSlots: 2, maxBranchesPerTask: 4 },
      cloneDir: (a, b) => {
        fs.cpSync(a, b, { recursive: true });
        return 'copy_fallback';
      },
    });

    const created = await slots.createExplorationSlot({
      sourceGrantId: 'g1',
      baseNodeId: 'n1',
      taskId: 't1',
      branchLabel: 'draft',
      premise: 'room B',
      ttlMs: 1000,
    });
    assert.equal(await slots.hasUncommittedChanges(created.slotId), false);

    // Edit workdir & advance clock past TTL (`now += 1001`, Codex Appendix §3 verbatim)
    fs.writeFileSync(path.join(slots.getSlotHostDir(created.slotId)!, 'test.txt'), 'edited', 'utf8');
    assert.equal(await slots.hasUncommittedChanges(created.slotId), true);

    now += 1001;
    const sealed = await slots.sealSlotCheckpoint(created.slotId, 'save');
    assert.ok(sealed.checkpointId);
    assert.equal(slots.getSlot(created.slotId)?.status, 'expired');
    assert.equal(
      mountTable.getEntryBySlotId(created.slotId),
      null,
      'Post-expiry safe seal MUST NOT re-mount expired slot into DesiredMountTable',
    );
    const sealedDir = slots.getSealedCheckpointDir(created.slotId, sealed.checkpointId)!;
    assert.ok(sealedDir);
    assert.equal(
      fs.readFileSync(path.join(sealedDir, 'test.txt'), 'utf8'),
      'edited',
      'Edited content MUST be preserved in immutable checkpoint even after TTL expired',
    );
  });
});

// ===========================================================================
// 6. P1-1 `unchanged`, `context-change`, & Stage 7.3 UI / Security Redlines
// ===========================================================================

describe('Stage 7.3 Codex Gate 6 — P1-1 unchanged, context-change & UI/redline parity', () => {
  it('blocks unchanged output from confirmation and rejects non-written dependency drift (theme.json) on commit', async () => {
    const root = makeTempDir('bp-codex-p11-');
    const stateDir = path.join(root, 'state');
    const app = new CollabLandingService({ stateDir });
    await app.waitForStartupReconcile();
    const orchestrator = new MultiNodeMergeOrchestrator({
      humanDecisions: app.humanDecisionStore,
      stagingDir: path.join(root, 'staging'),
      operationLog: app.operationLog,
    });

    // 1. Codex Appendix §2 `unchanged`
    const targetUnchanged = createSalonFolder(root, 'target-unchanged', 'base');
    const pUnchanged = await orchestrator.planMultiNodeMerge({
      selectedNodeIds: ['A', 'B'],
      targetHostPath: targetUnchanged,
      mergeMode: 'agent_semantic',
      instruction: 'Combine two drafts',
      snapshotDirOverrides: {
        base: createSalonFolder(root, 'base-u', 'base'),
        A: createSalonFolder(root, 'a-u', 'draft A'),
        B: createSalonFolder(root, 'b-u', 'draft B'),
      },
    });
    orchestrator.openAgentMergeSlot(pUnchanged.mergeId);
    const vUnchanged = orchestrator.verifyAgentMergeOutput(pUnchanged.mergeId);
    assert.equal(vUnchanged.slot.noEffectiveChanges, true);
    assert.equal(vUnchanged.readyForHumanConfirm, false);
    assert.equal(vUnchanged.plan.approvalToken, undefined);

    // 2. Codex Appendix §2 `context-change` (`theme.json` mutated after verify!)
    const targetCtx = createSalonFolder(root, 'target-ctx', 'base', 'B');
    const pCtx = await orchestrator.planMultiNodeMerge({
      selectedNodeIds: ['A', 'B'],
      targetHostPath: targetCtx,
      mergeMode: 'agent_semantic',
      instruction: 'Combine two drafts',
      snapshotDirOverrides: {
        base: createSalonFolder(root, 'base-c', 'base', 'B'),
        A: createSalonFolder(root, 'a-c', 'draft A', 'B'),
        B: createSalonFolder(root, 'b-c', 'draft B', 'B'),
      },
    });
    orchestrator.openAgentMergeSlot(pCtx.mergeId);
    fs.writeFileSync(
      path.join(orchestrator.getAgentMergeSlotHostPaths(pCtx.mergeId)!.outputDir, 'plan.md'),
      'reviewed',
      'utf8',
    );
    const vCtx = orchestrator.verifyAgentMergeOutput(pCtx.mergeId);
    assert.equal(vCtx.readyForHumanConfirm, true);

    // Non-written context file `theme.json` changes from B -> C AFTER verification!
    fs.writeFileSync(path.join(targetCtx, 'theme.json'), '{"room":"C"}', 'utf8');

    const driftedRes = await orchestrator.commitMultiNodeMerge(pCtx.mergeId, {
      humanConfirmed: true,
      approvalToken: vCtx.plan.approvalToken,
    });
    assert.equal(driftedRes.status, 'rejected_dependency_drifted');
    assert.ok((driftedRes.plan.staleReasons?.length ?? 0) > 0);
    assert.equal(fs.readFileSync(path.join(targetCtx, 'plan.md'), 'utf8'), 'base');
    assert.equal(fs.readFileSync(path.join(targetCtx, 'theme.json'), 'utf8'), '{"room":"C"}');
  });

  it('verifies Stage 7.3 UI (>16 diffs toggle, alerts, approvalToken, no-op toast), strict CSP, 5-button topbar, dist/ui === src/ui, 15 MCP tools & untouched bin/*', () => {
    const glassHtml = fs.readFileSync(path.join(uiDir, 'glass.html'), 'utf8');
    const glassJs = fs.readFileSync(path.join(uiDir, 'glass.js'), 'utf8');
    const preloadSrc = fs.readFileSync(
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'preload', 'glass-preload.cts'),
      'utf8',
    );

    assert.match(glassHtml, /Content-Security-Policy/i);
    assert.doesNotMatch(glassJs, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
    assert.doesNotMatch(glassJs, /\bwindow\.blur\s*\(/);
    assert.doesNotMatch(glassJs, /\bwindow\.confirm\s*\(/);

    // Exact 5 Glass macOS topbar buttons
    const actionsMatch = glassHtml.match(/<div class="macos-tb-actions">([\s\S]*?)<\/div>/);
    assert.ok(actionsMatch);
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

    // Stage 7.3 UI features
    assert.ok(glassJs.includes('btn-tree-merge-diffs-toggle'));
    assert.ok(glassJs.includes('totalVerifiedDiffCount'));
    assert.ok(glassJs.includes('approvalToken'));
    assert.ok(glassJs.includes('staleReasons'));
    assert.ok(glassJs.includes('noEffectiveChanges'));
    assert.ok(glassJs.includes('noop_already_matched'));
    assert.ok(glassHtml.includes('tree-merge-status-alerts'));
    assert.ok(preloadSrc.includes('approvalToken'));

    // dist/ui === src/ui byte parity
    assert.ok(fs.existsSync(distUiDir));
    for (const fileName of fs.readdirSync(uiDir)) {
      const srcPath = path.join(uiDir, fileName);
      if (!fs.statSync(srcPath).isFile()) continue;
      const distPath = path.join(distUiDir, fileName);
      assert.ok(fs.existsSync(distPath), `Missing dist/ui/${fileName}`);
      assert.equal(
        sha256File(srcPath),
        sha256File(distPath),
        `dist/ui/${fileName} MUST match src/ui/${fileName} byte-for-byte`,
      );
    }

    // Global MCP / Guest RPC / bin untouched redlines
    assert.equal(M1_MCP_TOOLS.length, 15);
    assert.equal(GUEST_CALL_METHODS.length, 26);
    const dirtyBin = execFileSync(
      'git',
      ['status', '--porcelain', '--', 'packages/macos-vm/bin'],
      { cwd: repoRoot, encoding: 'utf8' },
    ).trim();
    assert.equal(dirtyBin, '', `packages/macos-vm/bin/* MUST remain untouched:\n${dirtyBin}`);
  });
});

// ===========================================================================
// 7. P1-2 6-Snapshot Protection + Bidirectional Alias + LCA + Q4 Reconciling
// ===========================================================================

describe('Stage 7.3 Codex Gate 7 — P1-2 snapshot retention, bidirectional alias, LCA & Q4 Reconciling guard', () => {
  it('retains all 6 snapshots when protectedSnapshotIds is passed (vs 5 without), resolves chk_* <-> snap_* aliases across restart, and classifies DAG LCA deterministically', async () => {
    const homeDir = makeTempDir('bp-codex-p12-snap-');

    // 1. Codex Appendix §4 verbatim snapshot retention test
    for (const protect of [false, true]) {
      const hostPath = path.join(homeDir, `work-${protect}`);
      fs.mkdirSync(hostPath, { recursive: true });
      const tm = new ApfsFolderTimeMachine({
        homeDir,
        snapshotsDir: path.join(homeDir, `copies-${protect}`),
        cloneBinaryPath: path.join(homeDir, 'no-native-helper'),
      });
      try {
        const grant: SharedFolderGrant = {
          id: 'g1',
          mountName: 'Work',
          hostPath,
          mode: 'rw',
          enabled: true,
          addedAt: Date.now(),
        };
        let first: string | undefined;
        for (let i = 0; i < 6; i += 1) {
          fs.writeFileSync(path.join(hostPath, 'plan.md'), String(i), 'utf8');
          const s = await tm.createSnapshot(
            grant,
            `draft-${i}`,
            protect && first ? { protectedSnapshotIds: [first] } : {},
          );
          first ??= s.snapshotId;
        }
        const all = tm.listSnapshots(grant.id);
        if (protect) {
          assert.equal(all.length, 6);
          assert.equal(all.some((s) => s.snapshotId === first), true);
        } else {
          assert.equal(all.length, 5);
          assert.equal(all.some((s) => s.snapshotId === first), false);
        }
      } finally {
        tm.dispose();
      }
    }

    // 2. Bidirectional `chk_* <-> snap_*` alias persistence across restart
    const aliasSrc = path.join(homeDir, 'alias-src');
    fs.mkdirSync(aliasSrc, { recursive: true });
    fs.writeFileSync(path.join(aliasSrc, 'a.txt'), 'v1', 'utf8');
    const aliasSlotsDir = path.join(homeDir, 'alias-slots');
    const aliasGrant: SharedFolderGrant = {
      id: 'g-alias',
      mountName: 'AliasWork',
      hostPath: aliasSrc,
      mode: 'rw',
      enabled: true,
      addedAt: 1_767_000_000_000,
    };
    const fixedNow = () => 1_767_000_000_500;
    const sm1 = new ExplorationSlotManager({
      slotsDir: aliasSlotsDir,
      mountTable: new DesiredMountTable({ homeDir, now: fixedNow }),
      resolveGrant: () => aliasGrant,
      initialPolicy: { enabled: true, maxConcurrentSlots: 4, maxBranchesPerTask: 8 },
      cloneDir: (a, b) => {
        fs.cpSync(a, b, { recursive: true });
        return 'copy_fallback';
      },
      now: fixedNow,
    });
    const sl = await sm1.createExplorationSlot({
      sourceGrantId: aliasGrant.id,
      baseNodeId: 'n_base',
      branchLabel: 'alias-branch',
      premise: 'test alias lookup',
    });
    const sealed = await sm1.sealSlotCheckpoint(sl.slotId, 'seal-1');
    const tmSnapId = 'snap_tm_alias_999';
    sm1.registerTimeMachineSnapshotAlias(sl.slotId, sealed.checkpointId, tmSnapId);
    assert.ok(sm1.findSealedCheckpointDir(sealed.checkpointId, sl.slotId));
    assert.equal(
      sm1.findSealedCheckpointDir(tmSnapId, sl.slotId),
      sm1.findSealedCheckpointDir(sealed.checkpointId, sl.slotId),
    );

    // Reload ExplorationSlotManager from disk -> bidirectional lookup MUST survive restart!
    const sm2 = new ExplorationSlotManager({
      slotsDir: aliasSlotsDir,
      mountTable: new DesiredMountTable({ homeDir, now: fixedNow }),
      resolveGrant: () => aliasGrant,
      cloneDir: (a, b) => {
        fs.cpSync(a, b, { recursive: true });
        return 'copy_fallback';
      },
      now: fixedNow,
    });
    assert.equal(
      sm2.findSealedCheckpointDir(tmSnapId),
      sm2.findSealedCheckpointDir(sealed.checkpointId),
      'chk_* <-> snap_* alias lookup MUST persist across restart',
    );

    // 3. Deterministic `findLowestCommonAncestorDetailed` (`unique_lca` vs `ambiguous_lca`)
    const tree = new ProcessTreeStore({ storePath: path.join(homeDir, 'tree.json') });
    const nRoot = tree.recordSealedCheckpoint(makeCheckpoint(1, 'Root'), {
      branchId: MAIN_BRANCH_ID,
    });
    const brA = tree.recordExploreSlotBranch({
      baseNodeId: nRoot.nodeId,
      label: 'A',
      premise: 'A',
      exploreMode: 'directory_slot',
    });
    const brB = tree.recordExploreSlotBranch({
      baseNodeId: nRoot.nodeId,
      label: 'B',
      premise: 'B',
      exploreMode: 'directory_slot',
    });
    const a1 = tree.recordSealedCheckpoint(makeCheckpoint(2, 'A1'), {
      branchId: brA.branch.branchId,
    });
    const b1 = tree.recordSealedCheckpoint(makeCheckpoint(3, 'B1'), {
      branchId: brB.branch.branchId,
    });
    const uniqueRes = tree.findLowestCommonAncestorDetailed([a1.nodeId, b1.nodeId]);
    assert.equal(uniqueRes.mode, 'unique_lca');
    assert.equal(uniqueRes.lca?.nodeId, nRoot.nodeId);

    // Criss-cross merge creates two incomparable LCAs (`a1`, `b1`) -> `ambiguous_lca` independent of order!
    const brX = tree.recordExploreSlotBranch({
      baseNodeId: a1.nodeId,
      label: 'X',
      premise: 'X',
      exploreMode: 'directory_slot',
    });
    const brY = tree.recordExploreSlotBranch({
      baseNodeId: b1.nodeId,
      label: 'Y',
      premise: 'Y',
      exploreMode: 'directory_slot',
    });
    const xMerge = tree.recordMergeNode({
      targetBranchId: brX.branch.branchId,
      mergeParentNodeIds: [b1.nodeId],
      label: 'X merges B1',
      checkpoint: makeCheckpoint(4, 'X merges B1'),
    });
    const yMerge = tree.recordMergeNode({
      targetBranchId: brY.branch.branchId,
      mergeParentNodeIds: [a1.nodeId],
      label: 'Y merges A1',
      checkpoint: makeCheckpoint(5, 'Y merges A1'),
    });
    const amb1 = tree.findLowestCommonAncestorDetailed([xMerge.nodeId, yMerge.nodeId]);
    const amb2 = tree.findLowestCommonAncestorDetailed([yMerge.nodeId, xMerge.nodeId]);
    assert.equal(amb1.mode, 'ambiguous_lca');
    assert.equal(amb2.mode, 'ambiguous_lca');
    assert.equal(amb1.lca?.nodeId, amb2.lca?.nodeId, 'Ambiguous LCA tie-breaker MUST be order-independent');
  });

  it('blocks bp.tree.fork_explore in Reconciling state (canAgentAct=false) and rejects late responses across floor.epoch changes', async () => {
    const root = makeTempDir('bp-codex-q4-reconciling-');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    let vmState: VmLifecycleState = 'running';

    const grant: SharedFolderGrant = {
      id: 'g-q4',
      mountName: 'salon',
      hostPath: ws,
      mode: 'rw',
      enabled: true,
      addedAt: Date.now(),
    };
    const tree = new ProcessTreeStore({ storePath: path.join(root, 'tree.json') });
    tree.recordSealedCheckpoint(makeCheckpoint(1, 'Base'), { branchId: MAIN_BRANCH_ID });

    const controller = new VmAgentController({
      principalId: 'q4-reconciling-test',
      holdTimeoutMs: 5_000,
      ghostPreviewMs: 10,
      getVmState: () => vmState,
      getEnabledFolders: () => [grant],
      getFolderChanges: () => [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          added: ['human-edit.md'],
          modified: [],
          deleted: [],
          skippedGit: false,
        },
      ],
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

    let forkHook: (() => Promise<void> | void) | null = null;
    let forkInvocations = 0;

    const router = new VmGuestCallRouter({
      agentController: controller,
      askManager: new BatonAskManager(),
      relayStore: new BatonRelayStore({ storePath: path.join(root, 'relays.json') }),
      getVmState: () => vmState,
      getProcessTreeSnapshot: () => tree.toSanitizedState(),
      isRecoveryRequired: () => false,
      onRequestTakeover: () => {},
      captureMilestone: async ({ label }) => ({
        nodeId: 'n1',
        branchId: MAIN_BRANCH_ID,
        kind: 'sealed',
        label,
        seq: 2,
        timestamp: Date.now(),
        changedFileCount: 0,
      }),
      explorationHandlers: {
        forkExplore: async () => {
          forkInvocations += 1;
          if (forkHook) await forkHook();
          return {
            slot: {
              slotId: 'slot_q4_1',
              slotLeaseId: 'slease_q4_1',
              mountName: 'bp-slot-abcd1234',
              guestPath: '/Volumes/My Shared Files/bp-slot-abcd1234',
              branchId: 'br_exp_1',
              branchLabel: 'q4',
              sourceGrantId: grant.id,
              sourceMountName: grant.mountName,
              baseNodeId: 'n1',
              premise: 'test',
              grantGeneration: 1,
              mountGeneration: 1,
              status: 'active',
              changedFileCount: 0,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              expiresAt: Date.now() + 60_000,
              isolationNotice: 'notice',
            },
            branchId: 'br_exp_1',
            policy: {
              enabled: true,
              maxConcurrentSlots: 4,
              maxBranchesPerTask: 8,
              defaultSlotTtlMs: 60_000,
              allowMultiHarnessParallel: true,
            },
          };
        },
        listSlots: async () => ({
          slots: [],
          policy: {
            enabled: true,
            maxConcurrentSlots: 4,
            maxBranchesPerTask: 8,
            defaultSlotTtlMs: 60_000,
            allowMultiHarnessParallel: true,
          },
        }),
        compareNodes: async () => ({}),
        proposeMerge: async () => ({ status: 'planned', requiresHumanConfirmation: true }),
        getMergeStatus: async () => ({ plan: null, activePlans: [] }),
        releaseSlot: async () => {
          throw new Error('unused');
        },
      },
    });

    const agent: AgentSessionIdentity = { agentId: 'dsh-q4', harness: 'dsh' };

    // 1. Transition FloorArbiter into `Reconciling` (Human takeover -> handoff with delta -> canAgentObserve=true, canAgentAct=false)
    controller.beginHumanTakeover();
    await controller.completeHumanHandoff();
    const fl = controller.getFloorSnapshot();
    assert.equal(fl.state, 'Reconciling');
    assert.equal(fl.canAgentObserve, true);
    assert.equal(fl.canAgentAct, false);

    // `bp.tree.fork_explore` MUST be blocked while in `Reconciling` state!
    const blockedReconciling = await router.handleCall({
      connId: 1,
      guestReqId: 'q4-reconciling',
      method: 'bp.tree.fork_explore',
      params: { premise: 'must be blocked in Reconciling' },
      agent,
    });
    assert.equal(blockedReconciling.ok, false);
    assert.equal(forkInvocations, 0, 'Handler MUST NOT run while FloorArbiter is in Reconciling');

    // Acknowledge delta -> floor returns to `Agent` (`canAgentAct=true`)
    const ackRes = await router.handleCall({
      connId: 2,
      guestReqId: 'q4-ack',
      method: 'bp.ack',
      params: { all: true },
      agent,
    });
    assert.equal(ackRes.ok, true);
    assert.equal(controller.getFloorSnapshot().canAgentAct, true);

    // 2. Mid-flight takeover + rapid handoff + ack advances `floor.epoch` -> late response MUST fail with `FLOOR_EPOCH_CHANGED`!
    forkHook = async () => {
      controller.beginHumanTakeover();
      await controller.completeHumanHandoff();
      await router.handleCall({
        connId: 3,
        guestReqId: 'q4-ack-inner',
        method: 'bp.ack',
        params: { all: true },
        agent,
      });
    };

    const staleEpochRes = await router.handleCall({
      connId: 4,
      guestReqId: 'q4-stale-epoch',
      method: 'bp.tree.fork_explore',
      params: { premise: 'late response across epoch change' },
      agent,
    });
    assert.equal(staleEpochRes.ok, false);
    assert.equal(staleEpochRes.code, 'FLOOR_EPOCH_CHANGED');
  });
});
