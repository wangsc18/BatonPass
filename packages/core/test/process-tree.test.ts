import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  SharedFolderGrant,
  VmRecordedStep,
  VmTimelineCheckpoint,
} from '@batonpass/protocol';
import {
  ApfsFolderTimeMachine,
  buildSemanticEpisodes,
  MAIN_BRANCH_ID,
  MAX_THUMBNAIL_BASE64_CHARS,
  ProcessTreeError,
  ProcessTreeStore,
  TrajectoryStore,
} from '../src/index.js';

function withTempTreeEnv(
  fn: (ctx: {
    tmpRoot: string;
    homeDir: string;
    snapsDir: string;
    storePath: string;
    draftsDir: string;
  }) => Promise<void>,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-stage5b-pt-'));
  const homeDir = path.join(tmpRoot, 'home');
  const snapsDir = path.join(tmpRoot, 'snapshots');
  const storePath = path.join(tmpRoot, 'state', 'process-tree.json');
  const draftsDir = path.join(tmpRoot, 'state', 'drafts');
  fs.mkdirSync(homeDir, { recursive: true });
  return Promise.resolve()
    .then(() => fn({ tmpRoot, homeDir, snapsDir, storePath, draftsDir }))
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

function makeGrant(id: string, hostPath: string, mountName: string): SharedFolderGrant {
  return {
    id,
    hostPath,
    mountName,
    mode: 'rw',
    enabled: true,
    addedAt: Date.now(),
  };
}

function makeCheckpoint(
  checkpointId: string,
  seq: number,
  label: string,
  snaps: VmTimelineCheckpoint['sharedFolderSnapshots'],
  opts?: Partial<VmTimelineCheckpoint>,
): VmTimelineCheckpoint {
  return {
    checkpointId,
    seq,
    timestamp: 1_760_000_000_000 + seq * 1_000,
    label,
    trigger: 'file_change',
    sharedFolderSnapshots: snaps,
    changedFileCount: snaps.reduce((sum, s) => sum + s.fileCount, 0),
    ...opts,
  };
}

describe('Stage 5B: Collaborative Three-Position ProcessTreeStore & buildSemanticEpisodes', () => {
  it('persists atomically with 0o600 mode, initializes br_main, survives reload, and fails closed on symlinks/broad mode/corrupt JSON', async () => {
    await withTempTreeEnv(async ({ tmpRoot, storePath, draftsDir }) => {
      let clock = 1_760_000_000_000;
      const store = new ProcessTreeStore({ storePath, draftsDir, now: () => (clock += 100) });

      const initState = store.toSanitizedState();
      assert.equal(initState.version, 1);
      assert.equal(initState.branches.length, 1);
      assert.equal(initState.branches[0]!.branchId, MAIN_BRANCH_ID);
      assert.equal(initState.branches[0]!.status, 'active');
      assert.equal(initState.positions.liveBranchId, MAIN_BRANCH_ID);
      assert.equal(initState.positions.candidateStatus, 'none');

      // Record bookmark -> writes 0o600 atomic JSON file
      const mark = store.recordBookmark({
        label: '初版框架 /Users/alice/secret Bearer sk-ant-1234567890abcdef',
        note: 'token=supersecretvalue',
        seq: 1,
      });
      assert.equal(mark.kind, 'marker');
      assert.equal(mark.fileBaseNodeId, null);
      assert.equal(fs.lstatSync(storePath).mode & 0o777, 0o600);

      // Reload from disk preserves exact branch, node, and positions
      const reloaded = new ProcessTreeStore({ storePath, draftsDir });
      const st = reloaded.toSanitizedState();
      assert.equal(st.nodes.length, 1);
      assert.equal(st.nodes[0]!.nodeId, mark.nodeId);
      assert.equal(st.positions.liveHeadNodeId, mark.nodeId);
      const serialized = JSON.stringify(st);
      assert.equal(serialized.includes('/Users/alice'), false);
      assert.equal(serialized.includes('sk-ant-1234567890'), false);
      assert.equal(serialized.includes('supersecretvalue'), false);

      // Broad permissions (0o644) -> fail-closed!
      fs.chmodSync(storePath, 0o644);
      assert.throws(() => new ProcessTreeStore({ storePath, draftsDir }), /broad permissions|0600/i);

      // Corrupted JSON -> fail-closed!
      fs.chmodSync(storePath, 0o600);
      fs.writeFileSync(storePath, '{not-valid-json', { mode: 0o600 });
      assert.throws(() => new ProcessTreeStore({ storePath, draftsDir }), /Corrupted process-tree JSON/i);

      // Symlink target -> fail-closed on BOTH load and write!
      const decoy = path.join(tmpRoot, 'decoy.json');
      fs.writeFileSync(decoy, '{}', { mode: 0o600 });
      fs.unlinkSync(storePath);
      fs.symlinkSync(decoy, storePath);
      assert.throws(() => new ProcessTreeStore({ storePath, draftsDir }), /symlink/i);
    });
  });

  it('decouples Position 1 (view), Position 2 (live), and Position 3 (candidate draft), supports sealOnNextSave promotion, independent star/reject, and rolling snapshot protection', async () => {
    await withTempTreeEnv(async ({ homeDir, snapsDir, storePath, draftsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'budget');
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(repoDir, 'plan.md'), '# Plan v1\n');
      fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'notes-v1\n');
      fs.symlinkSync('notes.txt', path.join(repoDir, 'safe-link'));

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
        maxSnapshotsPerGrant: 2, // Small rolling pool to test protection!
      });

      const store = new ProcessTreeStore({ storePath, draftsDir });
      const grant = makeGrant('g-budget', repoDir, 'Budget');

      try {
        // 1. Sealed checkpoint #1 (v1)
        const snap1 = await tm.createSnapshot(grant, 'v1');
        const node1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_1', 2, '初稿完成', [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/Budget',
              snapshotId: snap1.snapshotId,
              fileCount: snap1.fileCount,
              method: snap1.method,
            },
          ]),
        );
        assert.equal(node1.kind, 'sealed');
        assert.equal(node1.fileBaseNodeId, node1.nodeId);
        assert.equal(store.getPositions().liveHeadNodeId, node1.nodeId);

        // 2. Zero-pause bookmark with `sealOnNextSave: true` -> marker anchored to node1
        const pendingMark = store.recordBookmark({
          label: '准备重写预算汇总',
          note: '保留初稿思路',
          seq: 5,
          sealOnNextSave: true,
        });
        assert.equal(pendingMark.kind, 'marker');
        assert.equal(pendingMark.fileBaseNodeId, node1.nodeId);
        assert.equal(pendingMark.pendingSealOnNextSave, true);

        // Attempting to fork directly from `'marker'` MUST fail-closed and guide to `fileBaseNodeId`!
        await assert.rejects(
          () =>
            store.forkBranchFromNode({
              nodeId: pendingMark.nodeId,
              timeMachine: tm,
              resolveGrant: () => grant,
            }),
          (err: unknown) => {
            assert.ok(err instanceof ProcessTreeError);
            assert.equal(err.code, 'NODE_NOT_SEALED');
            assert.equal(err.fileBaseNodeId, node1.nodeId);
            assert.match(err.message, new RegExp(node1.nodeId));
            return true;
          },
        );

        // 3. Next sealed checkpoint upgrades `pendingMark` in-place to forkable `'sealed'` node!
        fs.writeFileSync(path.join(repoDir, 'plan.md'), '# Plan v2\n');
        const snap2 = await tm.createSnapshot(grant, 'v2', {
          protectedSnapshotIds: store.getProtectedSnapshotIdsByGrant().get(grant.id) ?? [],
        });
        const promoted = store.recordSealedCheckpoint(
          makeCheckpoint('cp_2', 7, '自动保存 v2', [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/Budget',
              snapshotId: snap2.snapshotId,
              fileCount: snap2.fileCount,
              method: snap2.method,
            },
          ]),
        );
        assert.equal(promoted.nodeId, pendingMark.nodeId, 'pendingSealOnNextSave marker upgrades in-place');
        assert.equal(promoted.kind, 'sealed');
        assert.equal(promoted.fileBaseNodeId, promoted.nodeId);
        assert.equal(promoted.pendingSealOnNextSave, undefined);
        assert.equal(promoted.label, '准备重写预算汇总');

        // 4. Independent star & reject toggles (unstarring MUST NOT clear rejected!)
        let s = store.toggleStar(node1.nodeId);
        assert.equal(s.starred, true);
        assert.equal(s.rejected, undefined);
        s = store.toggleReject(node1.nodeId);
        assert.equal(s.starred, true);
        assert.equal(s.rejected, true);
        s = store.toggleStar(node1.nodeId);
        assert.equal(s.starred, undefined);
        assert.equal(s.rejected, true, 'Unstarring MUST NOT clear rejected state');
        // Re-star node1 so it stays protected across rolling N=2 pruning
        store.toggleStar(node1.nodeId);

        // 5. Partial checkpoint cannot be forked directly; guides to `promoted.nodeId`
        const partialNode = store.recordSealedCheckpoint(
          makeCheckpoint('cp_partial', 9, '部分保存', []),
          { kind: 'partial' },
        );
        assert.equal(partialNode.kind, 'partial');
        assert.equal(partialNode.fileBaseNodeId, promoted.nodeId);
        await assert.rejects(
          () => store.forkBranchFromNode({ nodeId: partialNode.nodeId, timeMachine: tm }),
          (err: unknown) => {
            assert.ok(err instanceof ProcessTreeError);
            assert.equal(err.code, 'NODE_NOT_SEALED');
            assert.equal(err.fileBaseNodeId, promoted.nodeId);
            return true;
          },
        );

        // 6. Position 1 (`setViewNode`) changes ONLY view focus — Position 2 & 3 untouched!
        const beforeView = store.getPositions();
        const afterView = store.setViewNode(node1.nodeId);
        assert.equal(afterView.viewNodeId, node1.nodeId);
        assert.equal(afterView.viewBranchId, MAIN_BRANCH_ID);
        assert.equal(afterView.liveBranchId, beforeView.liveBranchId);
        assert.equal(afterView.liveHeadNodeId, beforeView.liveHeadNodeId);
        assert.equal(afterView.candidateBranchId, null);

        // 7. Create 3 more snapshots passing `getProtectedSnapshotIdsByGrant()` -> starred `snap1` survives N=2 pool!
        for (let i = 3; i <= 5; i += 1) {
          fs.writeFileSync(path.join(repoDir, 'plan.md'), `# Plan v${i}\n`);
          await new Promise((r) => setTimeout(r, 5));
          const protectedIds = store.getProtectedSnapshotIdsByGrant().get(grant.id) ?? [];
          assert.ok(protectedIds.includes(snap1.snapshotId), 'Starred node1 snapshot must be protected');
          await tm.createSnapshot(grant, `v${i}`, { protectedSnapshotIds: protectedIds });
        }
        assert.ok(
          tm.listSnapshots(grant.id).some((snap) => snap.snapshotId === snap1.snapshotId),
          'Starred snapshot must survive rolling N=2 pruning',
        );

        // 8. Fork isolated CoW draft branch from `node1` -> updates ONLY Position 3!
        const liveHeadBeforeFork = store.getPositions().liveHeadNodeId;
        const fork1 = await store.forkBranchFromNode({
          nodeId: node1.nodeId,
          label: '稳健方案 B',
          timeMachine: tm,
          resolveGrant: () => grant,
        });
        assert.equal(fork1.positions.liveBranchId, MAIN_BRANCH_ID);
        assert.equal(fork1.positions.liveHeadNodeId, liveHeadBeforeFork);
        assert.equal(fork1.positions.candidateBranchId, fork1.branch.branchId);
        assert.equal(fork1.positions.candidateNodeId, fork1.rootNode.nodeId);
        assert.equal(fork1.positions.candidateStatus, 'draft_ready');
        assert.equal(fork1.branch.draftRootPath, undefined, 'Exported branch must omit internal draftRootPath');

        // Verify isolated CoW draft directory matches v1, excludes `.git`, keeps safe symlink, and NEVER touches live v5!
        const draftFolder = fork1.materializedFolders[0]!.draftPath;
        assert.equal(fs.readFileSync(path.join(draftFolder, 'plan.md'), 'utf8'), '# Plan v1\n');
        assert.equal(fs.existsSync(path.join(draftFolder, '.git')), false, 'Draft must exclude .git');
        assert.equal(fs.readlinkSync(path.join(draftFolder, 'safe-link')), 'notes.txt');
        assert.equal(
          fs.readFileSync(path.join(repoDir, 'plan.md'), 'utf8'),
          '# Plan v5\n',
          'Live host directory must NEVER be touched by forkBranchFromNode',
        );

        // Editing draft does NOT mutate original host folder
        fs.writeFileSync(path.join(draftFolder, 'plan.md'), '# Draft B custom edit\n');
        assert.equal(fs.readFileSync(path.join(repoDir, 'plan.md'), 'utf8'), '# Plan v5\n');

        // Archiving + forking again allocates strictly unique, never-reused branchId & workspacePathSlug!
        store.archiveBranch(fork1.branch.branchId);
        assert.equal(store.getPositions().candidateStatus, 'none');
        const fork2 = await store.forkBranchFromNode({
          nodeId: node1.nodeId,
          timeMachine: tm,
        });
        assert.notEqual(fork2.branch.branchId, fork1.branch.branchId);
        assert.notEqual(fork2.branch.workspacePathSlug, fork1.branch.workspacePathSlug);

        // 9. Sanitized compareNodeWithLiveAsync & compareNodesAsync (0 hostPath!)
        const vsLive = await store.compareNodeWithLiveAsync({
          nodeId: node1.nodeId,
          timeMachine: tm,
          resolveGrant: () => grant,
        });
        assert.equal(vsLive.toNodeId, 'live');
        assert.equal(vsLive.totalModified, 1);
        assert.deepEqual(vsLive.folders[0]!.modified, ['plan.md']);
        assert.equal(JSON.stringify(vsLive).includes(homeDir), false, 'Diff summary must NEVER leak hostPath');

        const vsNode = await store.compareNodesAsync({
          fromNodeId: node1.nodeId,
          toNodeId: promoted.nodeId,
          timeMachine: tm,
        });
        assert.equal(vsNode.totalModified, 1);
        assert.deepEqual(vsNode.folders[0]!.modified, ['plan.md']);
        assert.equal(JSON.stringify(vsNode).includes(homeDir), false);

        // 10. toSanitizedState NEVER leaks draftRootPath or hostPath
        const sanitized = store.toSanitizedState();
        const rawJson = JSON.stringify(sanitized);
        assert.equal(rawJson.includes('draftRootPath'), false);
        assert.equal(rawJson.includes(draftsDir), false);
        assert.equal(rawJson.includes(homeDir), false);
      } finally {
        tm.dispose();
      }
    });
  });

  it('forks CAS snapshots cleanly and fails closed on symlink escape targets without leaving partial draft files', async () => {
    await withTempTreeEnv(async ({ homeDir, snapsDir, storePath, draftsDir }) => {
      const casDir = path.join(homeDir, 'Projects', 'cas-fork');
      fs.mkdirSync(path.join(casDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(casDir, 'src', 'index.ts'), 'export const ok = 1;\n', { mode: 0o755 });

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
        defaultStorageMode: 'cas_manifest',
      });
      const store = new ProcessTreeStore({ storePath, draftsDir });
      const grant = makeGrant('g-cas-fork', casDir, 'CasFork');

      try {
        const snapSafe = await tm.createSnapshot(grant, 'cas-safe', { storageMode: 'cas_manifest' });
        const safeNode = store.recordSealedCheckpoint(
          makeCheckpoint('cp_cas_safe', 1, 'CAS 安全基线', [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/CasFork',
              snapshotId: snapSafe.snapshotId,
              fileCount: snapSafe.fileCount,
              method: snapSafe.method,
            },
          ]),
        );

        const forked = await store.forkBranchFromNode({ nodeId: safeNode.nodeId, timeMachine: tm });
        const draftPath = forked.materializedFolders[0]!.draftPath;
        assert.equal(fs.readFileSync(path.join(draftPath, 'src', 'index.ts'), 'utf8'), 'export const ok = 1;\n');
        assert.equal(fs.lstatSync(path.join(draftPath, 'src', 'index.ts')).mode & 0o777, 0o755);

        // Now add an escaping symlink and snapshot -> fork MUST fail-closed and clean up partial draft dir!
        fs.symlinkSync('../../../etc/hosts', path.join(casDir, 'src', 'escape-link'));
        const snapEscape = await tm.createSnapshot(grant, 'cas-escape', { storageMode: 'cas_manifest' });
        const escapeNode = store.recordSealedCheckpoint(
          makeCheckpoint('cp_cas_escape', 2, '含逃逸软链', [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/CasFork',
              snapshotId: snapEscape.snapshotId,
              fileCount: snapEscape.fileCount,
              method: snapEscape.method,
            },
          ]),
        );

        const draftsBefore = fs.readdirSync(draftsDir);
        await assert.rejects(
          () => store.forkBranchFromNode({ nodeId: escapeNode.nodeId, timeMachine: tm }),
          /symlink escape/i,
        );
        const draftsAfter = fs.readdirSync(draftsDir);
        assert.deepEqual(draftsAfter, draftsBefore, 'Failed fork must clean up partial draft directory completely');
      } finally {
        tm.dispose();
      }
    });
  });

  it('buildSemanticEpisodes groups steps purely by source switch, app switch, node boundary, and >45s gap while preserving original step.ids', () => {
    const t0 = 1_760_000_000_000;
    const steps: VmRecordedStep[] = [
      { id: 'st_1', seq: 1, timestamp: t0, source: 'agent', kind: 'click', appName: 'Numbers', summary: '点击单元格 A1' },
      { id: 'st_2', seq: 2, timestamp: t0 + 2_000, source: 'agent', kind: 'type_summary', appName: 'Numbers', charCount: 8, summary: '输入 8 个字符' },
      // App switch: Numbers -> TextEdit
      { id: 'st_3', seq: 3, timestamp: t0 + 5_000, source: 'agent', kind: 'click', appName: 'TextEdit', summary: '点击正文' },
      // Node boundary at seq 3 -> forces split before seq 4!
      { id: 'st_4', seq: 4, timestamp: t0 + 8_000, source: 'agent', kind: 'type_summary', appName: 'TextEdit', charCount: 12, summary: '继续编辑' },
      // Source switch: agent -> human
      { id: 'st_5', seq: 5, timestamp: t0 + 12_000, source: 'human', kind: 'click', appName: 'TextEdit', summary: '人工修改标题' },
      // Gap > 45s (50s later, same source & app) -> forces new episode!
      { id: 'st_6', seq: 6, timestamp: t0 + 62_000, source: 'human', kind: 'hotkey', appName: 'TextEdit', hotkey: 'Cmd+S', summary: '保存文档' },
    ];
    const nodes = [
      {
        nodeId: 'nd_cp3',
        branchId: MAIN_BRANCH_ID,
        parentNodeId: null,
        fileBaseNodeId: 'nd_cp3',
        kind: 'sealed' as const,
        seq: 3,
        timestamp: t0 + 6_000,
        label: '检查点 #3',
        trigger: 'file_change' as const,
        sharedFolderSnapshots: [],
        changedFileCount: 1,
      },
    ];

    const snapshotInputIds = steps.map((s) => s.id);
    const episodes = buildSemanticEpisodes(steps, nodes, MAIN_BRANCH_ID);

    assert.equal(episodes.length, 5, 'Should split into 5 semantic episodes (app switch, node boundary, source switch, >45s gap)');
    assert.deepEqual(episodes[0]!.steps.map((s) => s.id), ['st_1', 'st_2']);
    assert.equal(episodes[0]!.appName, 'Numbers');
    assert.deepEqual(episodes[1]!.steps.map((s) => s.id), ['st_3']);
    assert.deepEqual(episodes[1]!.nodeIds, ['nd_cp3']);
    assert.deepEqual(episodes[2]!.steps.map((s) => s.id), ['st_4']);
    assert.deepEqual(episodes[3]!.steps.map((s) => s.id), ['st_5']);
    assert.equal(episodes[3]!.source, 'human');
    assert.deepEqual(episodes[4]!.steps.map((s) => s.id), ['st_6']);

    // Purity check: original step.id values untouched
    assert.deepEqual(steps.map((s) => s.id), snapshotInputIds);
    const flattenedIds = episodes.flatMap((e) => e.steps.map((s) => s.id));
    assert.deepEqual(flattenedIds, snapshotInputIds);
  });

  it('Stage 5B-UX: supports zero-copy forkBranchFromNode({ materializeDraft: false }), activateBranch A -> B -> A round-trip preserving saved snapshots, and fail-closed activation checks', async () => {
    await withTempTreeEnv(async ({ homeDir, snapsDir, storePath, draftsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'branch-switch');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'summary.md'), '# v1\n');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
        maxSnapshotsPerGrant: 2, // Small pool to prove `'saved'` branch heads stay protected!
      });
      const store = new ProcessTreeStore({ storePath, draftsDir });
      const grant = makeGrant('g-sw', repoDir, 'Docs');

      try {
        // 1. Main branch (A): sealed A1 -> sealed A2
        const snapA1 = await tm.createSnapshot(grant, 'A1');
        const nodeA1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_a1', 1, '初稿 A1', [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/Docs',
              snapshotId: snapA1.snapshotId,
              fileCount: snapA1.fileCount,
              method: snapA1.method,
            },
          ]),
        );

        fs.writeFileSync(path.join(repoDir, 'summary.md'), '# v2 on branch A\n');
        await new Promise((r) => setTimeout(r, 5));
        const snapA2 = await tm.createSnapshot(grant, 'A2', {
          protectedSnapshotIds: store.getProtectedSnapshotIdsByGrant().get(grant.id) ?? [],
        });
        const nodeA2 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_a2', 4, '分支 A 终稿', [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/Docs',
              snapshotId: snapA2.snapshotId,
              fileCount: snapA2.fileCount,
              method: snapA2.method,
            },
          ]),
        );

        // 2. Zero-copy fork Branch B from A1 (`materializeDraft: false`)
        const forkB = await store.forkBranchFromNode({
          nodeId: nodeA1.nodeId,
          label: '方案 B',
          timeMachine: tm,
          materializeDraft: false,
        });
        assert.equal(forkB.materializedFolders.length, 0, 'materializeDraft: false must skip draft copies');
        assert.equal(fs.existsSync(draftsDir), false, 'draftsDir must not even be created when materializeDraft=false');
        assert.equal(forkB.branch.status, 'draft');
        assert.equal(forkB.positions.liveBranchId, MAIN_BRANCH_ID);
        assert.equal(forkB.positions.candidateBranchId, forkB.branch.branchId);

        // 3. Activate Branch B -> Main Branch A becomes `'saved'`, B becomes `'active'`, candidate clears!
        const posB = store.activateBranch(forkB.branch.branchId);
        assert.equal(posB.liveBranchId, forkB.branch.branchId);
        assert.equal(posB.liveHeadNodeId, forkB.rootNode.nodeId);
        assert.equal(posB.candidateBranchId, null);
        assert.equal(posB.candidateNodeId, null);
        assert.equal(posB.candidateStatus, 'none');

        const mainAfterSwitch = store.getBranch(MAIN_BRANCH_ID)!;
        assert.equal(mainAfterSwitch.status, 'saved');
        assert.equal(mainAfterSwitch.headNodeId, nodeA2.nodeId, 'Saved branch A head must remain untouched');
        assert.equal(store.getBranch(forkB.branch.branchId)!.status, 'active');

        // 4. Advance Branch B with 2 more checkpoints -> `'saved'` Branch A head (snapA2) & fork base (snapA1) survive N=2 pruning!
        let nodeB2Id = '';
        for (let i = 1; i <= 2; i += 1) {
          fs.writeFileSync(path.join(repoDir, 'summary.md'), `# branch B step ${i}\n`);
          await new Promise((r) => setTimeout(r, 5));
          const protectedIds = store.getProtectedSnapshotIdsByGrant().get(grant.id) ?? [];
          assert.ok(protectedIds.includes(snapA2.snapshotId), 'Saved branch A head snapshot must stay protected');
          assert.ok(protectedIds.includes(snapA1.snapshotId), 'Branch B fork base snapshot must stay protected');
          const snapB = await tm.createSnapshot(grant, `B${i}`, { protectedSnapshotIds: protectedIds });
          const nodeB = store.recordSealedCheckpoint(
            makeCheckpoint(`cp_b${i}`, 6 + i, `方案 B 进展 ${i}`, [
              {
                grantId: grant.id,
                mountName: grant.mountName,
                guestPath: '/Volumes/Docs',
                snapshotId: snapB.snapshotId,
                fileCount: snapB.fileCount,
                method: snapB.method,
              },
            ]),
          );
          nodeB2Id = nodeB.nodeId;
        }
        const survivingIds = tm.listSnapshots(grant.id).map((s) => s.snapshotId);
        assert.ok(survivingIds.includes(snapA2.snapshotId), 'Saved branch A snapshot survived rolling N=2 pool');

        // 5. Switch back A <- B (`activateBranch(br_main)`) -> B becomes `'saved'`, A returns `'active'`!
        const posBackA = store.activateBranch(MAIN_BRANCH_ID);
        assert.equal(posBackA.liveBranchId, MAIN_BRANCH_ID);
        assert.equal(posBackA.liveHeadNodeId, nodeA2.nodeId);
        assert.equal(store.getBranch(MAIN_BRANCH_ID)!.status, 'active');
        assert.equal(store.getBranch(forkB.branch.branchId)!.status, 'saved');
        assert.equal(store.getBranch(forkB.branch.branchId)!.headNodeId, nodeB2Id);

        // Persisted across reload!
        const reloaded = new ProcessTreeStore({ storePath, draftsDir });
        assert.equal(reloaded.getBranch(MAIN_BRANCH_ID)!.status, 'active');
        assert.equal(reloaded.getBranch(forkB.branch.branchId)!.status, 'saved');
        assert.equal(reloaded.getPositions().liveHeadNodeId, nodeA2.nodeId);

        // 6. Codex P1-1: isBranchTip + fail-closed rejection of non-tip historical activateBranch
        assert.equal(reloaded.isBranchTip(MAIN_BRANCH_ID, nodeA2.nodeId), true);
        assert.equal(reloaded.isBranchTip(MAIN_BRANCH_ID, nodeA1.nodeId), false);
        assert.equal(reloaded.isBranchTip(forkB.branch.branchId, nodeB2Id), true);
        assert.equal(reloaded.isBranchTip(MAIN_BRANCH_ID, nodeB2Id), false);

        // Non-tip historical nodeA1 MUST be rejected fail-closed with INVALID_OPERATION (instructing forkBranchFromNode)
        assert.throws(
          () => reloaded.activateBranch(MAIN_BRANCH_ID, nodeA1.nodeId),
          (err: unknown) =>
            err instanceof ProcessTreeError &&
            err.code === 'INVALID_OPERATION' &&
            /forkBranchFromNode/.test(err.message),
        );
        // Explicit activation of actual branch tip nodeA2 succeeds cleanly
        const posExplicitA2 = reloaded.activateBranch(MAIN_BRANCH_ID, nodeA2.nodeId);
        assert.equal(posExplicitA2.liveHeadNodeId, nodeA2.nodeId);

        assert.throws(
          () => reloaded.activateBranch('br_nonexistent'),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'BRANCH_NOT_FOUND',
        );
        assert.throws(
          () => reloaded.activateBranch(MAIN_BRANCH_ID, nodeB2Id),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'INVALID_OPERATION',
        );
        const markOnA = reloaded.recordBookmark({ label: '轻书签', seq: 20 });
        assert.throws(
          () => reloaded.activateBranch(MAIN_BRANCH_ID, markOnA.nodeId),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'NODE_NOT_SEALED',
        );
        reloaded.archiveBranch(forkB.branch.branchId);
        assert.throws(
          () => reloaded.activateBranch(forkB.branch.branchId),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'BRANCH_ARCHIVED',
        );
      } finally {
        tm.dispose();
      }
    });
  });

  it('Stage 5B-UX: enriches every node with sanitized coreEventSummary, coreEvents (<=3), and keyFiles (<=3) in both recording-ON and recording-OFF modes', async () => {
    await withTempTreeEnv(async ({ homeDir, snapsDir, storePath, draftsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'hover-demo');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'summary.md'), 'initial\n');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
      });
      const store = new ProcessTreeStore({ storePath, draftsDir });
      const grant = makeGrant('g-hover', repoDir, 'ProjectDocs');

      try {
        const snap1 = await tm.createSnapshot(grant, 'base');
        const nBase = store.recordSealedCheckpoint(
          makeCheckpoint(
            'cp_base',
            1,
            '初始基线',
            [
              {
                grantId: grant.id,
                mountName: grant.mountName,
                guestPath: '/Volumes/ProjectDocs',
                snapshotId: snap1.snapshotId,
                fileCount: 1,
                method: snap1.method,
              },
            ],
            { trigger: 'baseline' },
          ),
        );

        fs.writeFileSync(path.join(repoDir, 'summary.md'), 'agent edited\n');
        const snap2 = await tm.createSnapshot(grant, 'agent-edit');
        const nAgent = store.recordSealedCheckpoint(
          makeCheckpoint(
            'cp_agent',
            4,
            '修改 summary.md',
            [
              {
                grantId: grant.id,
                mountName: grant.mountName,
                guestPath: '/Volumes/ProjectDocs',
                snapshotId: snap2.snapshotId,
                fileCount: 1,
                method: snap2.method,
              },
            ],
            { trigger: 'file_change' },
          ),
        );

        const nHandoff = store.recordSealedCheckpoint(
          makeCheckpoint(
            'cp_handoff',
            6,
            '人工修订 summary.md',
            [
              {
                grantId: grant.id,
                mountName: grant.mountName,
                guestPath: '/Volumes/ProjectDocs',
                snapshotId: snap2.snapshotId,
                fileCount: 1,
                method: snap2.method,
              },
            ],
            { trigger: 'handoff' },
          ),
        );

        const nMark = store.recordBookmark({
          label: '检查点前标记',
          note: '确认数字准确 Bearer sk-ant-secret999999 /Users/alice/private.txt',
          seq: 7,
          sealOnNextSave: true,
        });

        // 1. Recording-ON path (with trajectory steps)
        const t0 = 1_760_000_000_000;
        const steps: VmRecordedStep[] = [
          {
            id: 's2',
            seq: 2,
            timestamp: t0 + 2_000,
            source: 'agent',
            kind: 'click',
            appName: '文本编辑',
            windowTitle: 'summary.md',
            summary: '点击 summary.md 编辑区',
          },
          {
            id: 's3',
            seq: 3,
            timestamp: t0 + 3_000,
            source: 'agent',
            kind: 'type_summary',
            appName: '文本编辑',
            charCount: 42,
            summary: '在 /Users/bob/secret/summary.md 输入 42 个字符',
          },
          {
            id: 's4',
            seq: 4,
            timestamp: t0 + 4_000,
            source: 'agent',
            kind: 'hotkey',
            appName: '文本编辑',
            hotkey: 'Cmd+S',
            summary: '保存 summary.md',
          },
          {
            id: 's5',
            seq: 5,
            timestamp: t0 + 5_000,
            source: 'human',
            kind: 'type_summary',
            appName: '文本编辑',
            charCount: 10,
            summary: '手动修订 summary.md 结论',
          },
          {
            id: 's6',
            seq: 6,
            timestamp: t0 + 6_000,
            source: 'human',
            kind: 'hotkey',
            appName: '文本编辑',
            hotkey: 'Cmd+S',
            summary: '保存并交还',
          },
        ];

        const stateWithSteps = store.toSanitizedState({ steps });
        const agentView = stateWithSteps.nodes.find((n) => n.nodeId === nAgent.nodeId)!;
        assert.match(agentView.coreEventSummary ?? '', /Agent.*文本编辑.*summary\.md.*3 步/);
        assert.ok((agentView.coreEvents?.length ?? 0) >= 1 && (agentView.coreEvents?.length ?? 0) <= 3);
        assert.ok(agentView.keyFiles?.includes('summary.md'));
        assert.ok((agentView.keyFiles?.length ?? 0) <= 3);

        const handoffView = stateWithSteps.nodes.find((n) => n.nodeId === nHandoff.nodeId)!;
        assert.match(handoffView.coreEventSummary ?? '', /人类接管.*文本编辑.*summary\.md.*2 步/);

        const rawOn = JSON.stringify(stateWithSteps);
        assert.equal(rawOn.includes('/Users/bob'), false);
        assert.equal(rawOn.includes('/Users/alice'), false);
        assert.equal(rawOn.includes('sk-ant-secret999999'), false);

        // 2. Recording-OFF path (empty steps) — still generates clean Chinese summaries for every node!
        const stateNoSteps = store.toSanitizedState({ steps: [] });
        for (const node of stateNoSteps.nodes) {
          assert.ok(node.coreEventSummary && node.coreEventSummary.length > 0, `Missing summary for ${node.nodeId}`);
          assert.ok(node.coreEvents && node.coreEvents.length >= 1 && node.coreEvents.length <= 3);
          assert.ok(Array.isArray(node.keyFiles) && node.keyFiles.length <= 3);
        }
        const baseOff = stateNoSteps.nodes.find((n) => n.nodeId === nBase.nodeId)!;
        assert.match(baseOff.coreEventSummary ?? '', /基线/);
        assert.ok(baseOff.keyFiles?.includes('ProjectDocs'));
        const handoffOff = stateNoSteps.nodes.find((n) => n.nodeId === nHandoff.nodeId)!;
        assert.match(handoffOff.coreEventSummary ?? '', /人类接管.*summary\.md/);
        const markOff = stateNoSteps.nodes.find((n) => n.nodeId === nMark.nodeId)!;
        assert.match(markOff.coreEventSummary ?? '', /人工标记.*待下次保存自动封存/);
      } finally {
        tm.dispose();
      }
    });
  });

  it('Stage 5B-UX2: supports 98,304-char thumbnails, forkBranchFromNode thumbnail inheritance, setNodeThumbnail atomic persistence/redaction, and 0 thumbnail leakage in TrajectoryStore public/JSONL exports', async () => {
    await withTempTreeEnv(async ({ homeDir, snapsDir, storePath, draftsDir }) => {
      assert.equal(MAX_THUMBNAIL_BASE64_CHARS, 98_304);

      const repoDir = path.join(homeDir, 'Projects', 'thumb-demo');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'doc.md'), '# thumb test\n');

      // High-detail 80,000-char base64 JPEG thumbnail (> old 65,536 cap, <= new 98,304 cap)
      const richThumb = 'A'.repeat(80_000);
      const oversizedThumb = 'A'.repeat(MAX_THUMBNAIL_BASE64_CHARS + 4);

      // 1. TrajectoryStore accepts 80k thumbnail in host state but strictly strips it from getPublicSummary() & exportJsonl()!
      const traj = new TrajectoryStore({ recordingEnabled: true });
      const cpRich = traj.recordCheckpoint({
        label: '高细节壁纸桌面',
        trigger: 'manual',
        thumbnailBase64: `data:image/jpeg;base64,${richThumb}`,
      });
      assert.equal(cpRich.thumbnailBase64, richThumb);
      assert.equal(traj.getHostTimelineState().checkpoints[0]?.thumbnailBase64, richThumb);
      assert.equal(
        traj.getPublicSummary().checkpoints[0]?.thumbnailBase64,
        undefined,
        'MCP getPublicSummary() MUST strictly omit thumbnailBase64 by default',
      );
      const jsonl = traj.exportJsonl();
      assert.equal(jsonl.includes('thumbnailBase64'), false, 'exportJsonl() MUST strictly omit thumbnailBase64 by default');
      assert.equal(jsonl.includes(richThumb.slice(0, 64)), false);

      // Oversized thumbnail (> 98_304) is still cleanly rejected
      const cpOver = traj.recordCheckpoint({
        label: '超大缩略图',
        trigger: 'manual',
        thumbnailBase64: oversizedThumb,
      });
      assert.equal(cpOver.thumbnailBase64, undefined);

      // 2. ProcessTreeStore: recordBookmark thumbnail, setNodeThumbnail backfill & privacy redaction, fork inheritance
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
      });
      const store = new ProcessTreeStore({ storePath, draftsDir });
      const grant = makeGrant('g-thumb', repoDir, 'ThumbDocs');

      try {
        // Bookmark with thumbnail + bookmark with privacyRedacted
        const bmWithThumb = store.recordBookmark({
          label: '带缩略图标记',
          seq: 1,
          thumbnailBase64: richThumb,
        });
        assert.equal(bmWithThumb.thumbnailBase64, richThumb);

        const bmRedacted = store.recordBookmark({
          label: '敏感密码界面标记',
          seq: 2,
          thumbnailBase64: richThumb,
          privacyRedacted: true,
        });
        assert.equal(bmRedacted.thumbnailBase64, undefined);
        assert.equal(bmRedacted.privacyRedacted, true);

        // Sealed checkpoint without thumbnail -> async backfill via setNodeThumbnail -> persists 0o600
        const snap1 = await tm.createSnapshot(grant, 'v1');
        const sealed1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_thumb_1', 3, '设计初稿', [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/ThumbDocs',
              snapshotId: snap1.snapshotId,
              fileCount: 1,
              method: snap1.method,
            },
          ]),
        );
        assert.equal(sealed1.thumbnailBase64, undefined);

        assert.equal(store.setNodeThumbnail('node_missing', richThumb), null);
        const updated = store.setNodeThumbnail(sealed1.nodeId, `data:image/jpeg;base64,${richThumb}`);
        assert.equal(updated?.thumbnailBase64, richThumb);
        assert.equal(fs.lstatSync(storePath).mode & 0o777, 0o600);

        // Fork inherits sanitized thumbnail onto new branch root node!
        const forkNormal = await store.forkBranchFromNode({
          nodeId: sealed1.nodeId,
          label: '继承缩略图分支',
          timeMachine: tm,
          materializeDraft: false,
        });
        assert.equal(forkNormal.rootNode.thumbnailBase64, richThumb);

        // Reload from disk verifies 8 MiB store limit & thumbnail persistence
        const reloaded = new ProcessTreeStore({ storePath, draftsDir });
        assert.equal(reloaded.getNode(sealed1.nodeId)?.thumbnailBase64, richThumb);
        assert.equal(reloaded.getNode(forkNormal.rootNode.nodeId)?.thumbnailBase64, richThumb);

        // Privacy-redacting an existing node via setNodeThumbnail strictly wipes thumbnail & prevents fork inheritance!
        const redactedSealed = reloaded.setNodeThumbnail(sealed1.nodeId, richThumb, {
          privacyRedacted: true,
        });
        assert.equal(redactedSealed?.thumbnailBase64, undefined);
        assert.equal(redactedSealed?.privacyRedacted, true);

        const forkRedacted = await reloaded.forkBranchFromNode({
          nodeId: sealed1.nodeId,
          label: '敏感脱敏分支',
          timeMachine: tm,
          materializeDraft: false,
        });
        assert.equal(forkRedacted.rootNode.thumbnailBase64, undefined);
        assert.equal(forkRedacted.rootNode.privacyRedacted, true);

        const reloaded2 = new ProcessTreeStore({ storePath, draftsDir });
        assert.equal(reloaded2.getNode(sealed1.nodeId)?.thumbnailBase64, undefined);
        assert.equal(reloaded2.getNode(sealed1.nodeId)?.privacyRedacted, true);
        assert.equal(reloaded2.getNode(forkRedacted.rootNode.nodeId)?.thumbnailBase64, undefined);

        // Stage 6A: sanitized optional `agent` identity pass-through across TrajectoryStore & ProcessTreeStore
        const dirtyAgent = {
          agentId: 'dsh-session-1\x00',
          harness: 'dsh',
          model: 'deepseek-4-flash',
          label: 'Agent /Users/alice/secret',
        };
        const stepWithAgent = traj.recordStep({
          source: 'agent',
          kind: 'exec',
          commandPreview: 'bp milestone "done"',
          agent: dirtyAgent,
        });
        assert.equal(stepWithAgent.agent?.agentId, 'dsh-session-1');
        assert.equal(stepWithAgent.agent?.harness, 'dsh');
        assert.equal(stepWithAgent.agent?.label?.includes('/Users/alice'), false);

        const bmAgent = reloaded2.recordBookmark({
          label: 'Agent 里程碑',
          seq: 10,
          agent: dirtyAgent,
        });
        assert.equal(bmAgent.agent?.agentId, 'dsh-session-1');
        assert.equal(bmAgent.agent?.harness, 'dsh');
        const exportedAgentState = reloaded2.toSanitizedState({ steps: [stepWithAgent] });
        const exportedBm = exportedAgentState.nodes.find((n) => n.nodeId === bmAgent.nodeId);
        assert.equal(exportedBm?.agent?.agentId, 'dsh-session-1');
        assert.equal(JSON.stringify(exportedAgentState).includes('/Users/alice'), false);
      } finally {
        tm.dispose();
      }
    });
  });

  it('Stage 6B (Codex Appendix C + P0-3): stores 90x 98KB thumbnails in tree-thumbs/ sidecars (process-tree.json stays tiny & reloadable), migrates legacy inline thumbnails, enforces 200-file LRU cap, and enforces symmetric pre-write byte cap', async () => {
    await withTempTreeEnv(async ({ tmpRoot, storePath, draftsDir }) => {
      let clock = 1_760_000_000_000;
      const store = new ProcessTreeStore({ storePath, draftsDir, now: () => (clock += 100) });

      // 1. Codex Appendix C stress test: 90 bookmarks each carrying a full 98,304-char thumbnail (~8.8 MB inline -> previously > 8 MiB crash!)
      const maxThumb = 'A'.repeat(MAX_THUMBNAIL_BASE64_CHARS);
      const createdIds: string[] = [];
      for (let i = 0; i < 90; i += 1) {
        const bm = store.recordBookmark({
          label: `压力测试节点 #${i + 1}`,
          seq: i + 1,
          thumbnailBase64: maxThumb,
        });
        createdIds.push(bm.nodeId);
        assert.equal(bm.thumbnailBase64, maxThumb);
        assert.ok(typeof bm.thumbnailCapturedAt === 'number');
      }

      // process-tree.json MUST stay tiny (<< 8 MiB) with ZERO inline thumbnailBase64!
      const jsonSize = fs.statSync(storePath).size;
      assert.ok(jsonSize < 250_000, `Expected tiny process-tree.json without inline thumbs, got ${jsonSize} bytes`);
      const rawJson = fs.readFileSync(storePath, 'utf8');
      assert.equal(rawJson.includes('thumbnailBase64'), false, 'process-tree.json MUST NOT inline thumbnailBase64');

      // Sidecar directory `tree-thumbs/` is 0o700 and contains 90 0o600 `.jpg` files
      const thumbsDir = store.getThumbsDir();
      assert.equal(fs.lstatSync(thumbsDir).mode & 0o777, 0o700);
      const thumbFiles = fs.readdirSync(thumbsDir).filter((f) => f.endsWith('.jpg'));
      assert.equal(thumbFiles.length, 90);
      assert.equal(fs.lstatSync(path.join(thumbsDir, thumbFiles[0]!)).mode & 0o777, 0o600);

      // Fresh reload from disk succeeds cleanly and rehydrates thumbnails on demand!
      const reloaded = new ProcessTreeStore({ storePath, draftsDir, now: () => (clock += 100) });
      assert.equal(reloaded.listNodes().length, 90);
      assert.equal(reloaded.getNode(createdIds[0]!)?.thumbnailBase64, maxThumb);
      assert.equal(reloaded.getNode(createdIds[89]!)?.thumbnailBase64, maxThumb);
      assert.equal(reloaded.getNode(createdIds[0]!, { includeThumbnail: false })?.thumbnailBase64, undefined);

      // toSanitizedState({ includeThumbnails: false }) strips ALL base64 while keeping thumbnailCapturedAt
      const lightExport = reloaded.toSanitizedState({ includeThumbnails: false });
      assert.equal(JSON.stringify(lightExport).includes('thumbnailBase64'), false);
      assert.ok(typeof lightExport.nodes[0]?.thumbnailCapturedAt === 'number');
      const fullExport = reloaded.toSanitizedState({ includeThumbnails: true });
      assert.equal(fullExport.nodes[89]?.thumbnailBase64, maxThumb);

      // 2. Sidecar LRU eviction (> 200 files): star node #0, add 115 more thumbnails (total 205) -> capped at <= 200 files & starred #0 survives!
      reloaded.toggleStar(createdIds[0]!);
      for (let i = 90; i < 205; i += 1) {
        reloaded.recordBookmark({
          label: `LRU 测试 #${i + 1}`,
          seq: i + 1,
          thumbnailBase64: 'B'.repeat(400),
        });
      }
      const afterLruFiles = fs.readdirSync(thumbsDir).filter((f) => f.endsWith('.jpg'));
      assert.ok(afterLruFiles.length <= 200, `Expected <= 200 sidecar thumbs after LRU, got ${afterLruFiles.length}`);
      assert.equal(reloaded.getNode(createdIds[0]!)?.thumbnailBase64, maxThumb, 'Starred node thumbnail should survive LRU eviction');

      // 3. Legacy inline `thumbnailBase64` migration on load
      const legacyStorePath = path.join(tmpRoot, 'legacy', 'process-tree.json');
      const legacyDraftsDir = path.join(tmpRoot, 'legacy', 'drafts');
      fs.mkdirSync(path.dirname(legacyStorePath), { recursive: true, mode: 0o700 });
      const legacyThumb = 'C'.repeat(4_000);
      const legacyPayload = {
        version: 1,
        nextBranchSeq: 1,
        allocatedBranchIds: [MAIN_BRANCH_ID],
        allocatedSlugs: ['main'],
        branches: [
          {
            branchId: MAIN_BRANCH_ID,
            label: '主分支 (A)',
            parentBranchId: null,
            forkedFromNodeId: null,
            headNodeId: 'node_legacy_1',
            workspacePathSlug: 'main',
            status: 'active',
            createdAt: 1_760_000_000_000,
          },
        ],
        nodes: [
          {
            nodeId: 'node_legacy_1',
            branchId: MAIN_BRANCH_ID,
            parentNodeId: null,
            fileBaseNodeId: null,
            kind: 'marker',
            seq: 1,
            timestamp: 1_760_000_000_000,
            label: '旧格式内联缩略图节点',
            trigger: 'bookmark',
            sharedFolderSnapshots: [],
            changedFileCount: 0,
            thumbnailBase64: legacyThumb,
          },
        ],
        positions: {
          viewNodeId: null,
          viewBranchId: null,
          liveBranchId: MAIN_BRANCH_ID,
          liveHeadNodeId: 'node_legacy_1',
          workspaceGeneration: 1,
          controlOwner: 'Agent',
          candidateBranchId: null,
          candidateNodeId: null,
          candidateStatus: 'none',
        },
      };
      fs.writeFileSync(legacyStorePath, JSON.stringify(legacyPayload, null, 2), { mode: 0o600 });

      const migrated = new ProcessTreeStore({ storePath: legacyStorePath, draftsDir: legacyDraftsDir });
      assert.equal(migrated.getNode('node_legacy_1')?.thumbnailBase64, legacyThumb);
      assert.ok(fs.existsSync(path.join(migrated.getThumbsDir(), 'node_legacy_1.jpg')));
      assert.equal(
        fs.readFileSync(legacyStorePath, 'utf8').includes('thumbnailBase64'),
        false,
        'Legacy inline thumbnailBase64 MUST be migrated out of process-tree.json immediately on load',
      );

      // 4. Symmetric pre-write byte cap (`maxStoreBytes`) -> compacts first, then refuses fail-closed BEFORE writing an unreadable file!
      const capStorePath = path.join(tmpRoot, 'capped', 'process-tree.json');
      const capDraftsDir = path.join(tmpRoot, 'capped', 'drafts');
      const capped = new ProcessTreeStore({
        storePath: capStorePath,
        draftsDir: capDraftsDir,
        maxStoreBytes: 4_096,
        now: () => (clock += 100),
      });
      let hitCap = false;
      let countBeforeCap = 0;
      for (let i = 0; i < 40; i += 1) {
        countBeforeCap = capped.listNodes().length;
        try {
          capped.recordBookmark({
            label: `紧凑容量测试节点 #${i + 1} ${'X'.repeat(80)}`,
            note: `冗余备注 ${'N'.repeat(160)}`,
            seq: i + 1,
          });
        } catch (err) {
          assert.ok(err instanceof ProcessTreeError && err.code === 'INVALID_STORE');
          assert.match(err.message, /exceeds symmetric limit/i);
          hitCap = true;
          break;
        }
      }
      assert.equal(hitCap, true, 'Must hit symmetric pre-write byte limit fail-closed');
      assert.equal(capped.listNodes().length, countBeforeCap, 'Failed over-cap write MUST roll back in-memory node');
      assert.ok(fs.statSync(capStorePath).size <= 4_096, 'On-disk file MUST stay <= maxStoreBytes so restart never breaks');
      // Fresh reload with the SAME maxStoreBytes succeeds with zero error!
      const reloadedCapped = new ProcessTreeStore({
        storePath: capStorePath,
        draftsDir: capDraftsDir,
        maxStoreBytes: 4_096,
      });
      assert.equal(reloadedCapped.listNodes().length, countBeforeCap);
    });
  });

  it('M0-4: preserves branch premise & rejectedReason across all 5 round-trips (write, read, restart, legacy upgrade, IPC) with sanitization and CoW rollback', async () => {
    await withTempTreeEnv(async ({ tmpRoot, homeDir, snapsDir, storePath, draftsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'm04-branch-meta');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'route.txt'), 'main gate\n');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
      });
      const grant = makeGrant('g-m04', repoDir, 'RouteDocs');
      const store = new ProcessTreeStore({ storePath, draftsDir });

      try {
        const snap1 = await tm.createSnapshot(grant, 'base');
        const sealed = store.recordSealedCheckpoint(
          makeCheckpoint('cp_m04_1', 1, '初始路线', [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/RouteDocs',
              snapshotId: snap1.snapshotId,
              fileCount: 1,
              method: snap1.method,
            },
          ]),
        );

        // 1. Write: main branch updateBranchMetadata + forkBranchFromNode with premise + archiveBranch with rejectedReason
        const updatedMain = store.updateBranchMetadata(MAIN_BRANCH_ID, {
          premise: '按注册地址正门排路 /Users/alice/secret Bearer sk-ant-secret999999',
        });
        assert.ok(updatedMain.premise?.includes('按注册地址正门排路'));
        assert.equal(updatedMain.premise?.includes('/Users/alice'), false);
        assert.equal(updatedMain.premise?.includes('sk-ant-secret999999'), false);

        const forkB = await store.forkBranchFromNode({
          nodeId: sealed.nodeId,
          label: '乙支（访客入口）',
          premise: '改走楼后访客入口，步行 3 分钟',
          timeMachine: tm,
          materializeDraft: false,
        });
        assert.equal(forkB.branch.premise, '改走楼后访客入口，步行 3 分钟');

        const archivedB = store.archiveBranch(forkB.branch.branchId, {
          rejectedReason: '客户最终改约线上，仅保留主线参考',
        });
        assert.equal(archivedB.status, 'archived');
        assert.equal(archivedB.premise, '改走楼后访客入口，步行 3 分钟');
        assert.equal(archivedB.rejectedReason, '客户最终改约线上，仅保留主线参考');

        // 2. Read via getBranch, listBranches, toSanitizedState
        assert.equal(store.getBranch(MAIN_BRANCH_ID)?.premise, updatedMain.premise);
        const stateBeforeReload = store.toSanitizedState();
        const bExport = stateBeforeReload.branches.find((b) => b.branchId === forkB.branch.branchId)!;
        assert.equal(bExport.premise, '改走楼后访客入口，步行 3 分钟');
        assert.equal(bExport.rejectedReason, '客户最终改约线上，仅保留主线参考');
        assert.equal('draftRootPath' in bExport, false);

        // 3. Restart reload preserves premise & rejectedReason byte-for-byte
        const restarted = new ProcessTreeStore({ storePath, draftsDir });
        assert.equal(restarted.getBranch(MAIN_BRANCH_ID)?.premise, updatedMain.premise);
        assert.equal(restarted.getBranch(forkB.branch.branchId)?.premise, '改走楼后访客入口，步行 3 分钟');
        assert.equal(
          restarted.getBranch(forkB.branch.branchId)?.rejectedReason,
          '客户最终改约线上，仅保留主线参考',
        );

        // Clearing metadata via null & CoW rollback on symlink failure
        const decoy = path.join(tmpRoot, 'decoy-tree.json');
        fs.writeFileSync(decoy, '{}', { mode: 0o600 });
        fs.unlinkSync(storePath);
        fs.symlinkSync(decoy, storePath);
        assert.throws(
          () => restarted.updateBranchMetadata(MAIN_BRANCH_ID, { premise: '不得污染内存' }),
          /symlink/i,
        );
        assert.equal(restarted.getBranch(MAIN_BRANCH_ID)?.premise, updatedMain.premise);
        fs.unlinkSync(storePath);

        const clearedMain = restarted.updateBranchMetadata(MAIN_BRANCH_ID, { premise: null });
        assert.equal(clearedMain.premise, undefined);
        assert.equal(new ProcessTreeStore({ storePath, draftsDir }).getBranch(MAIN_BRANCH_ID)?.premise, undefined);

        // 4. Legacy v1 JSON read & upgrade round-trip (file lacking premise/rejectedReason)
        const legacyPath = path.join(tmpRoot, 'legacy-m04', 'process-tree.json');
        const legacyDrafts = path.join(tmpRoot, 'legacy-m04', 'drafts');
        fs.mkdirSync(path.dirname(legacyPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          legacyPath,
          JSON.stringify(
            {
              version: 1,
              nextBranchSeq: 1,
              allocatedBranchIds: [MAIN_BRANCH_ID],
              allocatedSlugs: ['main'],
              branches: [
                {
                  branchId: MAIN_BRANCH_ID,
                  label: '主分支 (A)',
                  parentBranchId: null,
                  forkedFromNodeId: null,
                  headNodeId: null,
                  workspacePathSlug: 'main',
                  status: 'active',
                  createdAt: 1_760_000_000_000,
                },
              ],
              nodes: [],
              positions: {
                viewNodeId: null,
                viewBranchId: null,
                liveBranchId: MAIN_BRANCH_ID,
                liveHeadNodeId: null,
                workspaceGeneration: 1,
                controlOwner: 'Agent',
                candidateBranchId: null,
                candidateNodeId: null,
                candidateStatus: 'none',
              },
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
        const upgraded = new ProcessTreeStore({ storePath: legacyPath, draftsDir: legacyDrafts });
        assert.equal(upgraded.getBranch(MAIN_BRANCH_ID)?.premise, undefined);
        upgraded.updateBranchMetadata(MAIN_BRANCH_ID, {
          premise: '升级后记录的主分支前提',
          rejectedReason: '验证字段落盘',
        });
        const reloadedUpgraded = new ProcessTreeStore({ storePath: legacyPath, draftsDir: legacyDrafts });
        assert.equal(reloadedUpgraded.getBranch(MAIN_BRANCH_ID)?.premise, '升级后记录的主分支前提');
        assert.equal(reloadedUpgraded.getBranch(MAIN_BRANCH_ID)?.rejectedReason, '验证字段落盘');

        // 5. IPC round-trip (structuredClone & JSON)
        const sanitized = reloadedUpgraded.toSanitizedState();
        assert.deepEqual(structuredClone(sanitized), sanitized);
        assert.deepEqual(JSON.parse(JSON.stringify(sanitized)), sanitized);
        assert.equal(
          JSON.parse(JSON.stringify(sanitized)).branches[0].premise,
          '升级后记录的主分支前提',
        );
      } finally {
        tm.dispose();
      }
    });
  });

  it('Stage 7: supports multi-parent DAG LCA (2/3+ nodes & post-merge), recordExploreSlotBranch, recordMergeNode, recordHostActionNode, and all 5 round-trips for Stage 7 fields', async () => {
    await withTempTreeEnv(async ({ tmpRoot, homeDir, snapsDir, storePath, draftsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'stage7-dag');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'route.md'), '# Base Route\n');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
      });
      const grant = makeGrant('g-s7', repoDir, 'Stage7Docs');
      let clock = 1_760_200_000_000;
      const store = new ProcessTreeStore({ storePath, draftsDir, now: () => (clock += 1_000) });

      const makeSnapRef = (snapshotId: string, fileCount: number, method: 'apfs_clonefile' | 'copy_fallback') => [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: '/Volumes/Stage7Docs',
          snapshotId,
          fileCount,
          method,
        },
      ];

      try {
        // 1. Sealed root R on main -> sealed A1 on main
        const snapR = await tm.createSnapshot(grant, 'R');
        const nodeR = store.recordSealedCheckpoint(
          makeCheckpoint('cp_s7_r', 1, '基线 R', makeSnapRef(snapR.snapshotId, snapR.fileCount, snapR.method)),
        );

        fs.writeFileSync(path.join(repoDir, 'route.md'), '# Main A1\n');
        const snapA1 = await tm.createSnapshot(grant, 'A1');
        const nodeA1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_s7_a1', 2, '主线 A1', makeSnapRef(snapA1.snapshotId, snapA1.fileCount, snapA1.method)),
        );

        // 2. Parallel exploration branches B (dsh) & C (claude-code) sprouted from R without mutating live head A1!
        const slotB = store.recordExploreSlotBranch({
          baseNodeId: nodeR.nodeId,
          label: '探索槽 B（楼后入口）',
          premise: '走楼后访客入口节省 5 分钟',
          slotId: 'bp-slot-b01',
          assignedHarness: { agentId: 'dsh-1', harness: 'dsh', model: 'deepseek-4-flash', label: 'DSH' },
          exploreMode: 'directory_slot',
        });
        assert.equal(slotB.branch.slotId, 'bp-slot-b01');
        assert.equal(slotB.branch.assignedHarness?.harness, 'dsh');
        assert.equal(slotB.branch.exploreMode, 'directory_slot');
        assert.equal(slotB.rootNode.nodeRole, 'explore_slot');
        assert.equal(slotB.rootNode.slotId, 'bp-slot-b01');
        assert.equal(store.getPositions().liveBranchId, MAIN_BRANCH_ID);
        assert.equal(store.getPositions().liveHeadNodeId, nodeA1.nodeId);

        const slotC = store.recordExploreSlotBranch({
          baseNodeId: nodeR.nodeId,
          label: '探索槽 C（南门路线）',
          premise: '测试南门直达电梯',
          slotId: 'bp-slot-c02',
          assignedHarness: { agentId: 'claude-1', harness: 'claude-code', label: 'Claude' },
          exploreMode: 'directory_slot',
        });

        // Advance B -> B1 (sealed) and C -> C1 (sealed) -> C2 (marker)
        fs.writeFileSync(path.join(repoDir, 'route.md'), '# Branch B1\n');
        const snapB1 = await tm.createSnapshot(grant, 'B1');
        const nodeB1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_s7_b1', 4, 'B1 步行段 3 分钟', makeSnapRef(snapB1.snapshotId, snapB1.fileCount, snapB1.method)),
          { branchId: slotB.branch.branchId, nodeRole: 'explore_slot', slotId: 'bp-slot-b01' },
        );

        fs.writeFileSync(path.join(repoDir, 'route.md'), '# Branch C1\n');
        const snapC1 = await tm.createSnapshot(grant, 'C1');
        const nodeC1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_s7_c1', 5, 'C1 封面方案', makeSnapRef(snapC1.snapshotId, snapC1.fileCount, snapC1.method)),
          { branchId: slotC.branch.branchId, nodeRole: 'explore_slot', slotId: 'bp-slot-c02' },
        );
        const nodeC2Marker = store.recordBookmark({
          branchId: slotC.branch.branchId,
          label: 'C2 临时书签',
          seq: 6,
        });

        // directory_slot on unsealed marker fails closed; single_file_candidate succeeds!
        assert.throws(
          () =>
            store.recordExploreSlotBranch({
              baseNodeId: nodeC2Marker.nodeId,
              exploreMode: 'directory_slot',
            }),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'NODE_NOT_SEALED',
        );
        const singleFileCand = store.recordExploreSlotBranch({
          baseNodeId: nodeC2Marker.nodeId,
          label: '单文件候选',
          premise: '仅比较路线.xlsx',
          exploreMode: 'single_file_candidate',
        });
        assert.equal(singleFileCand.branch.exploreMode, 'single_file_candidate');
        assert.equal(singleFileCand.rootNode.fileBaseNodeId, nodeC1.nodeId);

        // 3. LCA checks before merge (2-node, 3-node with marker, ancestor-descendant, invalid)
        assert.equal(store.findLowestCommonAncestor([nodeA1.nodeId, nodeB1.nodeId])?.nodeId, nodeR.nodeId);
        assert.equal(
          store.findLowestCommonAncestor([nodeA1.nodeId, nodeB1.nodeId, nodeC2Marker.nodeId])?.nodeId,
          nodeR.nodeId,
        );
        assert.equal(store.findLowestCommonAncestor([nodeR.nodeId, nodeA1.nodeId])?.nodeId, nodeR.nodeId);
        assert.equal(store.findLowestCommonAncestor([nodeC1.nodeId, nodeC2Marker.nodeId])?.nodeId, nodeC1.nodeId);
        assert.equal(store.findLowestCommonAncestor([]), null);
        assert.equal(store.findLowestCommonAncestor([nodeA1.nodeId, 'node_missing']), null);

        // 4. Record true 3-parent DAG merge commit on br_main merging [A1, B1, C1] (original branches B & C stay untouched!)
        fs.writeFileSync(path.join(repoDir, 'route.md'), '# Merged A1+B1+C1\n');
        const snapMerge = await tm.createSnapshot(grant, 'Merge1');
        const mergeNode = store.recordMergeNode({
          targetBranchId: MAIN_BRANCH_ID,
          mergeParentNodeIds: [nodeA1.nodeId, nodeB1.nodeId, nodeC1.nodeId],
          checkpoint: makeCheckpoint(
            'cp_s7_merge1',
            10,
            '合并 A1 + B1 + C1',
            makeSnapRef(snapMerge.snapshotId, snapMerge.fileCount, snapMerge.method),
          ),
          mergeSummary: '保留 A 到达时间 09:30，取 B 步行段 3 分钟，取 C 封面 /Users/alice/secret',
          slotId: 'bp-merge-m01',
          humanVerified: true,
          agent: { agentId: 'claude-1', harness: 'claude-code' },
        });
        assert.deepEqual(mergeNode.mergeParentNodeIds, [nodeA1.nodeId, nodeB1.nodeId, nodeC1.nodeId]);
        assert.equal(mergeNode.parentNodeId, nodeA1.nodeId);
        assert.equal(mergeNode.nodeRole, 'merge_commit');
        assert.equal(mergeNode.trigger, 'merge');
        assert.equal(mergeNode.slotId, 'bp-merge-m01');
        assert.equal(mergeNode.humanVerified, true);
        assert.equal(mergeNode.mergeSummary?.includes('/Users/alice'), false);
        assert.ok(mergeNode.mergeSummary?.includes('保留 A 到达时间 09:30'));
        // Source branches B & C remain 100% intact!
        assert.equal(store.getBranch(slotB.branch.branchId)?.headNodeId, nodeB1.nodeId);
        assert.equal(store.getBranch(slotC.branch.branchId)?.headNodeId, nodeC2Marker.nodeId);

        // Validation errors on recordMergeNode
        assert.throws(
          () => store.recordMergeNode({ mergeParentNodeIds: [] }),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'INVALID_OPERATION',
        );
        assert.throws(
          () => store.recordMergeNode({ mergeParentNodeIds: ['node_does_not_exist'] }),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'NODE_NOT_FOUND',
        );

        // 5. TRUE DAG LCA after merge! Advance main M1 -> D1, and advance B1 -> B2 -> LCA(D1, B2) MUST be B1 (via mergeParentNodeIds), NOT R!
        fs.writeFileSync(path.join(repoDir, 'route.md'), '# Main D1 after merge\n');
        const snapD1 = await tm.createSnapshot(grant, 'D1');
        const nodeD1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_s7_d1', 12, '主线 D1', makeSnapRef(snapD1.snapshotId, snapD1.fileCount, snapD1.method)),
        );
        fs.writeFileSync(path.join(repoDir, 'route.md'), '# Branch B2\n');
        const snapB2 = await tm.createSnapshot(grant, 'B2');
        const nodeB2 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_s7_b2', 13, '分支 B2', makeSnapRef(snapB2.snapshotId, snapB2.fileCount, snapB2.method)),
          { branchId: slotB.branch.branchId },
        );
        const dagLca = store.findLowestCommonAncestor([nodeD1.nodeId, nodeB2.nodeId]);
        assert.equal(
          dagLca?.nodeId,
          nodeB1.nodeId,
          'Post-merge DAG LCA(D1, B2) must traverse mergeParentNodeIds and return B1 instead of root R',
        );

        // 6. recordHostActionNode for M1 host handback & M3 delivery anchor
        const handbackNode = store.recordHostActionNode({
          nodeRole: 'host_edit_handback',
          label: '第一站改 09:30 交还',
          mergeSummary: '第一站到达时间 09:00 → 09:30（仅这次拜访）',
          humanVerified: true,
          seq: 14,
        });
        assert.equal(handbackNode.nodeRole, 'host_edit_handback');
        assert.equal(handbackNode.trigger, 'host_copy_handback');
        assert.equal(handbackNode.humanVerified, true);

        const deliveryNode = store.recordHostActionNode({
          nodeRole: 'delivery_anchor',
          label: '已核验交付 2 家公司',
          humanVerified: true,
          seq: 15,
        });
        assert.equal(deliveryNode.nodeRole, 'delivery_anchor');
        assert.equal(deliveryNode.trigger, 'delivery');

        // 7. Restart reload & IPC round-trips preserve every single Stage 7 field verbatim!
        const restarted = new ProcessTreeStore({ storePath, draftsDir });
        const reloadedMerge = restarted.getNode(mergeNode.nodeId)!;
        assert.deepEqual(reloadedMerge.mergeParentNodeIds, [nodeA1.nodeId, nodeB1.nodeId, nodeC1.nodeId]);
        assert.equal(reloadedMerge.nodeRole, 'merge_commit');
        assert.equal(reloadedMerge.slotId, 'bp-merge-m01');
        assert.equal(reloadedMerge.humanVerified, true);
        assert.equal(reloadedMerge.mergeSummary, mergeNode.mergeSummary);

        const reloadedBranchB = restarted.getBranch(slotB.branch.branchId)!;
        assert.equal(reloadedBranchB.slotId, 'bp-slot-b01');
        assert.equal(reloadedBranchB.assignedHarness?.harness, 'dsh');
        assert.equal(reloadedBranchB.exploreMode, 'directory_slot');

        // updateBranchMetadata clears slotId after release
        const releasedBranchB = restarted.updateBranchMetadata(slotB.branch.branchId, { slotId: null });
        assert.equal(releasedBranchB.slotId, undefined);

        // Exported sanitized state renders clean Chinese summaries & passes structuredClone + JSON IPC round-trips!
        const exported = restarted.toSanitizedState();
        assert.deepEqual(structuredClone(exported), exported);
        assert.deepEqual(JSON.parse(JSON.stringify(exported)), exported);
        const exportedMerge = exported.nodes.find((n) => n.nodeId === mergeNode.nodeId)!;
        assert.match(exportedMerge.coreEventSummary ?? '', /多节点归并/);
        const exportedHandback = exported.nodes.find((n) => n.nodeId === handbackNode.nodeId)!;
        assert.match(exportedHandback.coreEventSummary ?? '', /宿主副本交还/);
        const exportedDelivery = exported.nodes.find((n) => n.nodeId === deliveryNode.nodeId)!;
        assert.match(exportedDelivery.coreEventSummary ?? '', /交付核验锚点/);

        // 8. Legacy v1 JSON read & upgrade round-trip (pre-Stage 7 store lacking DAG fields loads cleanly and upgrades)
        const legacyPath = path.join(tmpRoot, 'legacy-s7', 'process-tree.json');
        const legacyDrafts = path.join(tmpRoot, 'legacy-s7', 'drafts');
        fs.mkdirSync(path.dirname(legacyPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          legacyPath,
          JSON.stringify(
            {
              version: 1,
              nextBranchSeq: 1,
              allocatedBranchIds: [MAIN_BRANCH_ID],
              allocatedSlugs: ['main'],
              branches: [
                {
                  branchId: MAIN_BRANCH_ID,
                  label: '主分支 (A)',
                  parentBranchId: null,
                  forkedFromNodeId: null,
                  headNodeId: 'node_legacy_root',
                  workspacePathSlug: 'main',
                  status: 'active',
                  createdAt: 1_760_000_000_000,
                },
              ],
              nodes: [
                {
                  nodeId: 'node_legacy_root',
                  branchId: MAIN_BRANCH_ID,
                  parentNodeId: null,
                  fileBaseNodeId: 'node_legacy_root',
                  kind: 'sealed',
                  seq: 1,
                  timestamp: 1_760_000_000_000,
                  label: '旧基线',
                  trigger: 'baseline',
                  sharedFolderSnapshots: makeSnapRef(snapR.snapshotId, snapR.fileCount, snapR.method),
                  changedFileCount: 1,
                },
              ],
              positions: {
                viewNodeId: null,
                viewBranchId: null,
                liveBranchId: MAIN_BRANCH_ID,
                liveHeadNodeId: 'node_legacy_root',
                workspaceGeneration: 1,
                controlOwner: 'Agent',
                candidateBranchId: null,
                candidateNodeId: null,
                candidateStatus: 'none',
              },
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
        const upgraded = new ProcessTreeStore({ storePath: legacyPath, draftsDir: legacyDrafts });
        assert.equal(upgraded.getNode('node_legacy_root')?.mergeParentNodeIds, undefined);
        const upMerge = upgraded.recordMergeNode({
          mergeParentNodeIds: ['node_legacy_root'],
          mergeSummary: '旧库升级后首条 DAG 合并',
        });
        const reloadedUpgraded = new ProcessTreeStore({ storePath: legacyPath, draftsDir: legacyDrafts });
        assert.deepEqual(reloadedUpgraded.getNode(upMerge.nodeId)?.mergeParentNodeIds, ['node_legacy_root']);
        assert.equal(reloadedUpgraded.getNode(upMerge.nodeId)?.nodeRole, 'merge_commit');
      } finally {
        tm.dispose();
      }
    });
  });

  it('Stage 7.1: supports updateNodeMetadata, DAG-safe deleteNode (reparent, mergeParentNodeIds rewrite, sidecar cleanup, safety gates), pruneBranch, and cleanupRedundantBootBaselines', async () => {
    await withTempTreeEnv(async ({ tmpRoot, homeDir, snapsDir, storePath, draftsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'stage71-mgmt');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'doc.md'), '# boot\n');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
      });
      const grant = makeGrant('g-s71', repoDir, 'MgmtDocs');
      let clock = 1_760_300_000_000;
      const store = new ProcessTreeStore({ storePath, draftsDir, now: () => (clock += 1_000) });

      const makeSnapRef = (snapshotId: string, fileCount: number, method: 'apfs_clonefile' | 'copy_fallback') => [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: '/Volumes/MgmtDocs',
          snapshotId,
          fileCount,
          method,
        },
      ];
      const sampleThumb = 'D'.repeat(2_000);

      try {
        // 1. Build graph: boot1 -> boot2(starred) -> boot3(protected) -> work1 -> bm1 -> work2(liveHead)
        const sBoot1 = await tm.createSnapshot(grant, 'boot1');
        const boot1 = store.recordSealedCheckpoint(
          {
            ...makeCheckpoint('cp_boot1', 1, 'VM 启动基线', makeSnapRef(sBoot1.snapshotId, sBoot1.fileCount, sBoot1.method), { trigger: 'baseline' }),
            changedFileCount: 0,
            thumbnailBase64: sampleThumb,
          },
        );
        const sBoot2 = await tm.createSnapshot(grant, 'boot2');
        const boot2 = store.recordSealedCheckpoint(
          {
            ...makeCheckpoint('cp_boot2', 2, 'VM 启动基线', makeSnapRef(sBoot2.snapshotId, sBoot2.fileCount, sBoot2.method), { trigger: 'baseline' }),
            changedFileCount: 0,
            thumbnailBase64: sampleThumb,
          },
        );
        store.toggleStar(boot2.nodeId);

        const sBoot3 = await tm.createSnapshot(grant, 'boot3');
        const boot3 = store.recordSealedCheckpoint(
          {
            ...makeCheckpoint('cp_boot3', 3, 'VM 启动基线', makeSnapRef(sBoot3.snapshotId, sBoot3.fileCount, sBoot3.method), { trigger: 'baseline' }),
            changedFileCount: 0,
          },
        );

        fs.writeFileSync(path.join(repoDir, 'doc.md'), '# work1\n');
        const sWork1 = await tm.createSnapshot(grant, 'work1');
        const work1 = store.recordSealedCheckpoint(
          {
            ...makeCheckpoint('cp_work1', 4, '初稿完成', makeSnapRef(sWork1.snapshotId, sWork1.fileCount, sWork1.method), { trigger: 'manual' }),
            changedFileCount: 1,
            thumbnailBase64: sampleThumb,
          },
        );

        const bm1 = store.recordBookmark({
          label: '原始书签',
          note: '旧备注',
          seq: 5,
          thumbnailBase64: sampleThumb,
        });

        // 2. updateNodeMetadata: sanitizes label (<=80) & note (<=240), clears empty note, refreshes coreEventSummary, rejects blank label, CoW rollback on symlink!
        const editedBm = store.updateNodeMetadata(bm1.nodeId, {
          label: `精修阶段节点 /Users/alice/secret ${'L'.repeat(100)}`,
          note: `已核对客户反馈 Bearer sk-ant-secret123456 ${'N'.repeat(300)}`,
        });
        assert.ok(editedBm.label.length <= 80);
        assert.equal(editedBm.label.includes('/Users/alice'), false);
        assert.ok((editedBm.note?.length ?? 0) <= 240);
        assert.equal(editedBm.note?.includes('sk-ant-secret123456'), false);
        assert.match(editedBm.coreEventSummary ?? '', /精修阶段节点/);

        // Clearing note with empty string removes `note`
        const clearedNote = store.updateNodeMetadata(bm1.nodeId, { note: '   ' });
        assert.equal(clearedNote.note, undefined);

        // Blank label rejected fail-closed without mutating memory
        assert.throws(
          () => store.updateNodeMetadata(bm1.nodeId, { label: '   ' }),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'INVALID_OPERATION',
        );
        assert.equal(store.getNode(bm1.nodeId)?.label, editedBm.label);

        // 3. Sprout exploration branch B from work1 -> advance B1 -> B2, and merge [bm1, B2] onto br_main (now liveHead = mergeNode)
        const branchB = store.recordExploreSlotBranch({
          baseNodeId: work1.nodeId,
          label: '探索分支 B',
          premise: '尝试简化结构',
          slotId: 'bp-slot-s71',
          exploreMode: 'directory_slot',
          setAsCandidate: true,
        });
        fs.writeFileSync(path.join(repoDir, 'doc.md'), '# B1\n');
        const sB1 = await tm.createSnapshot(grant, 'B1');
        const nodeB1 = store.recordSealedCheckpoint(
          {
            ...makeCheckpoint('cp_b1', 6, 'B1 进展', makeSnapRef(sB1.snapshotId, sB1.fileCount, sB1.method)),
            thumbnailBase64: sampleThumb,
          },
          { branchId: branchB.branch.branchId },
        );
        fs.writeFileSync(path.join(repoDir, 'doc.md'), '# B2\n');
        const sB2 = await tm.createSnapshot(grant, 'B2');
        const nodeB2 = store.recordSealedCheckpoint(
          {
            ...makeCheckpoint('cp_b2', 7, 'B2 进展', makeSnapRef(sB2.snapshotId, sB2.fileCount, sB2.method)),
            thumbnailBase64: sampleThumb,
          },
          { branchId: branchB.branch.branchId },
        );

        const sMerge = await tm.createSnapshot(grant, 'Merge');
        const mergeNode = store.recordMergeNode({
          targetBranchId: MAIN_BRANCH_ID,
          mergeParentNodeIds: [bm1.nodeId, nodeB2.nodeId],
          checkpoint: makeCheckpoint('cp_merge', 8, '合入 B2', makeSnapRef(sMerge.snapshotId, sMerge.fileCount, sMerge.method)),
          mergeSummary: '合入 B2 简化结构',
        });

        // Set viewNodeId onto bm1 before deleting bm1 to verify position fallback
        store.setViewNode(bm1.nodeId);

        // 4. deleteNode safety gates
        assert.throws(
          () => store.deleteNode(mergeNode.nodeId),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'CANNOT_DELETE_LIVE_HEAD',
        );
        assert.throws(
          () => store.deleteNode(bm1.nodeId, { protectedNodeIds: [bm1.nodeId] }),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'NODE_REFERENCED_BY_ACTIVE_SLOT',
        );

        // CoW rollback on symlink failure: memory AND sidecar thumbnail must survive untouched!
        const bmThumbFile = path.join(store.getThumbsDir(), `${bm1.nodeId}.jpg`);
        assert.equal(fs.existsSync(bmThumbFile), true);
        const decoy = path.join(tmpRoot, 'decoy-s71.json');
        fs.writeFileSync(decoy, '{}', { mode: 0o600 });
        fs.unlinkSync(storePath);
        fs.symlinkSync(decoy, storePath);
        assert.throws(() => store.deleteNode(bm1.nodeId), /symlink/i);
        assert.ok(store.getNode(bm1.nodeId), 'Failed deleteNode persist MUST keep node in memory');
        assert.equal(fs.existsSync(bmThumbFile), true, 'Failed deleteNode persist MUST NOT delete sidecar thumb');
        fs.unlinkSync(storePath);

        // 5. Real deleteNode on bm1 & nodeB2: reparents children, rewrites mergeParentNodeIds (dedup & exclude parentNodeId), deletes sidecar .jpg!
        const delBm = store.deleteNode(bm1.nodeId);
        assert.equal(delBm.deletedNodeId, bm1.nodeId);
        assert.deepEqual(delBm.reparentedChildIds, [mergeNode.nodeId]);
        assert.equal(store.getNode(bm1.nodeId), null);
        assert.equal(fs.existsSync(bmThumbFile), false, 'Deleted node sidecar .jpg MUST be removed');
        assert.equal(store.getNode(mergeNode.nodeId)?.parentNodeId, work1.nodeId);
        // mergeParentNodeIds replaced bm1 -> work1, then excluded work1 because work1 === mergeNode.parentNodeId!
        assert.deepEqual(store.getNode(mergeNode.nodeId)?.mergeParentNodeIds, [nodeB2.nodeId]);
        assert.equal(store.getPositions().viewNodeId, work1.nodeId);

        // Deleting nodeB2 rewrites mergeNode.mergeParentNodeIds [nodeB2] -> [nodeB1] and updates branchB.headNodeId -> nodeB1!
        const b2ThumbFile = path.join(store.getThumbsDir(), `${nodeB2.nodeId}.jpg`);
        assert.equal(fs.existsSync(b2ThumbFile), true);
        store.deleteNode(nodeB2.nodeId);
        assert.equal(fs.existsSync(b2ThumbFile), false);
        assert.deepEqual(store.getNode(mergeNode.nodeId)?.mergeParentNodeIds, [nodeB1.nodeId]);
        assert.equal(store.getBranch(branchB.branch.branchId)?.headNodeId, nodeB1.nodeId);

        // 6. pruneBranch safety gates & full DAG cleanup
        assert.throws(
          () => store.pruneBranch(MAIN_BRANCH_ID),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'CANNOT_PRUNE_LIVE_BRANCH',
        );
        assert.throws(
          () => store.pruneBranch(branchB.branch.branchId, { protectedBranchIds: [branchB.branch.branchId] }),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'BRANCH_HAS_ACTIVE_SLOT',
        );
        assert.throws(
          () => store.pruneBranch(branchB.branch.branchId, { protectedNodeIds: [nodeB1.nodeId] }),
          (err: unknown) => err instanceof ProcessTreeError && err.code === 'BRANCH_HAS_ACTIVE_SLOT',
        );

        store.setViewNode(nodeB1.nodeId);
        const b1ThumbFile = path.join(store.getThumbsDir(), `${nodeB1.nodeId}.jpg`);
        assert.equal(fs.existsSync(b1ThumbFile), true);
        const pruned = store.pruneBranch(branchB.branch.branchId);
        assert.equal(pruned.prunedBranchId, branchB.branch.branchId);
        assert.deepEqual(pruned.deletedNodeIds.sort(), [branchB.rootNode.nodeId, nodeB1.nodeId].sort());
        assert.equal(store.getBranch(branchB.branch.branchId), null);
        assert.equal(fs.existsSync(b1ThumbFile), false);
        // mergeNode's mergeParentNodeIds replaced nodeB1 -> work1, excluded because work1 === parentNodeId -> clean undefined!
        assert.equal(store.getNode(mergeNode.nodeId)?.mergeParentNodeIds, undefined);
        // viewNodeId & candidateBranchId fell back safely!
        assert.equal(pruned.positions.viewNodeId, mergeNode.nodeId);
        assert.equal(pruned.positions.candidateBranchId, null);
        assert.equal(pruned.positions.candidateStatus, 'none');

        // 7. cleanupRedundantBootBaselines: add a newer 4th boot baseline so boot1 is redundant while boot2(starred), boot3(protected), boot4(newest) are kept!
        const sBoot4 = await tm.createSnapshot(grant, 'boot4');
        const boot4 = store.recordSealedCheckpoint(
          {
            ...makeCheckpoint('cp_boot4', 9, 'VM 启动基线', makeSnapRef(sBoot4.snapshotId, sBoot4.fileCount, sBoot4.method), { trigger: 'baseline' }),
            changedFileCount: 0,
          },
        );
        const boot1ThumbFile = path.join(store.getThumbsDir(), `${boot1.nodeId}.jpg`);
        assert.equal(fs.existsSync(boot1ThumbFile), true);

        const cleanupRes = store.cleanupRedundantBootBaselines({
          protectedNodeIds: [boot3.nodeId],
        });
        assert.deepEqual(cleanupRes.deletedNodeIds, [boot1.nodeId]);
        assert.deepEqual(
          cleanupRes.keptBaselineIds.sort(),
          [boot2.nodeId, boot3.nodeId, boot4.nodeId].sort(),
        );
        assert.equal(store.getNode(boot1.nodeId), null);
        assert.equal(fs.existsSync(boot1ThumbFile), false, 'Cleaned baseline sidecar thumb MUST be removed');
        assert.equal(store.getNode(boot2.nodeId)?.parentNodeId, null, 'boot2 reparented cleanly to root');

        // Second cleanup is a clean no-op
        const secondCleanup = store.cleanupRedundantBootBaselines({ protectedNodeIds: [boot3.nodeId] });
        assert.deepEqual(secondCleanup.deletedNodeIds, []);

        // Fresh reload from disk succeeds cleanly with 0 corruption!
        const reloaded = new ProcessTreeStore({ storePath, draftsDir });
        assert.equal(reloaded.getBranch(branchB.branch.branchId), null);
        assert.equal(reloaded.getNode(boot1.nodeId), null);
        assert.ok(reloaded.getNode(boot2.nodeId)?.starred);
        assert.equal(reloaded.getPositions().liveHeadNodeId, boot4.nodeId);
      } finally {
        tm.dispose();
      }
    });
  });

  it('Stage 7.3 P0-5: findLowestCommonAncestorDetailed classifies unique_lca, ambiguous_lca (criss-cross merge), and disjoint_side_by_side deterministically regardless of nodeIds order', async () => {
    await withTempTreeEnv(async ({ homeDir, snapsDir, storePath, draftsDir }) => {
      const repoDir = path.join(homeDir, 'workspace-lca-detailed');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'plan.md'), '# Root\n');

      const grant = makeGrant('grant_lca_det', repoDir, 'Project');
      const tm = new ApfsFolderTimeMachine({ snapshotsDir: snapsDir, homeDir });
      let clock = 1_760_600_000_000;
      const store = new ProcessTreeStore({ storePath, draftsDir, now: () => (clock += 500) });

      const snapRef = (s: { snapshotId: string; fileCount: number; method: 'apfs_clonefile' | 'copy_fallback' }) => [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
          snapshotId: s.snapshotId,
          fileCount: s.fileCount,
          method: s.method,
        },
      ];

      try {
        // 1. Disjoint / empty / missing inputs -> disjoint_side_by_side
        assert.deepEqual(store.findLowestCommonAncestorDetailed([]), {
          lca: null,
          mode: 'disjoint_side_by_side',
          candidates: [],
        });

        // Root marker without snapshots -> no sealed common ancestor yet
        const rootMarker = store.recordBookmark({ label: '无快照根', seq: 1 });
        const rootOnlyUnsealed = store.findLowestCommonAncestorDetailed([rootMarker.nodeId]);
        assert.equal(rootOnlyUnsealed.mode, 'disjoint_side_by_side');
        assert.equal(rootOnlyUnsealed.lca, null);
        assert.deepEqual(rootOnlyUnsealed.candidates, []);

        // 2. Build root R -> branches A and B -> unique_lca
        const sR = await tm.createSnapshot(grant, 'R');
        const nodeR = store.recordSealedCheckpoint(
          makeCheckpoint('cp_lca_r', 2, 'Root R', snapRef(sR)),
        );
        const brA = store.recordExploreSlotBranch({
          baseNodeId: nodeR.nodeId,
          label: 'Branch A',
          premise: 'A',
          slotId: 'slot_lca_a',
        });
        const brB = store.recordExploreSlotBranch({
          baseNodeId: nodeR.nodeId,
          label: 'Branch B',
          premise: 'B',
          slotId: 'slot_lca_b',
        });

        fs.writeFileSync(path.join(repoDir, 'plan.md'), '# A1\n');
        const sA1 = await tm.createSnapshot(grant, 'A1');
        const nodeA1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_lca_a1', 3, 'Node A1', snapRef(sA1)),
          { branchId: brA.branch.branchId },
        );

        fs.writeFileSync(path.join(repoDir, 'plan.md'), '# B1\n');
        const sB1 = await tm.createSnapshot(grant, 'B1');
        const nodeB1 = store.recordSealedCheckpoint(
          makeCheckpoint('cp_lca_b1', 4, 'Node B1', snapRef(sB1)),
          { branchId: brB.branch.branchId },
        );

        const uniqueAB = store.findLowestCommonAncestorDetailed([nodeA1.nodeId, nodeB1.nodeId]);
        const uniqueBA = store.findLowestCommonAncestorDetailed([nodeB1.nodeId, nodeA1.nodeId]);
        assert.equal(uniqueAB.mode, 'unique_lca');
        assert.equal(uniqueAB.lca?.nodeId, nodeR.nodeId);
        assert.deepEqual(uniqueAB.candidates.map((c) => c.nodeId), [nodeR.nodeId]);
        assert.equal(uniqueBA.mode, 'unique_lca');
        assert.equal(uniqueBA.lca?.nodeId, uniqueAB.lca?.nodeId);
        assert.equal(store.findLowestCommonAncestor([nodeA1.nodeId, nodeB1.nodeId])?.nodeId, nodeR.nodeId);

        // 3. Criss-cross DAG merge -> ambiguous_lca with 2 incomparable minimal common ancestors (A1 & B1)!
        //    M1 on branch A merges [A1, B1]; M2 on branch B merges [B1, A1]
        fs.writeFileSync(path.join(repoDir, 'plan.md'), '# M1\n');
        const sM1 = await tm.createSnapshot(grant, 'M1');
        const nodeM1 = store.recordMergeNode({
          targetBranchId: brA.branch.branchId,
          mergeParentNodeIds: [nodeA1.nodeId, nodeB1.nodeId],
          checkpoint: makeCheckpoint('cp_lca_m1', 5, 'Criss-Cross M1', snapRef(sM1)),
        });

        fs.writeFileSync(path.join(repoDir, 'plan.md'), '# M2\n');
        const sM2 = await tm.createSnapshot(grant, 'M2');
        const nodeM2 = store.recordMergeNode({
          targetBranchId: brB.branch.branchId,
          mergeParentNodeIds: [nodeB1.nodeId, nodeA1.nodeId],
          checkpoint: makeCheckpoint('cp_lca_m2', 6, 'Criss-Cross M2', snapRef(sM2)),
        });

        const ambig12 = store.findLowestCommonAncestorDetailed([nodeM1.nodeId, nodeM2.nodeId]);
        const ambig21 = store.findLowestCommonAncestorDetailed([nodeM2.nodeId, nodeM1.nodeId]);
        assert.equal(ambig12.mode, 'ambiguous_lca');
        assert.equal(ambig12.candidates.length, 2);
        assert.deepEqual(
          ambig12.candidates.map((c) => c.nodeId).sort(),
          [nodeA1.nodeId, nodeB1.nodeId].sort(),
        );
        // Strictly order-invariant across [M1, M2] vs [M2, M1]!
        assert.equal(ambig21.mode, 'ambiguous_lca');
        assert.equal(ambig21.lca?.nodeId, ambig12.lca?.nodeId);
        assert.deepEqual(
          ambig21.candidates.map((c) => c.nodeId),
          ambig12.candidates.map((c) => c.nodeId),
        );
        // Backward-compatible findLowestCommonAncestor returns the exact primary lca
        assert.equal(
          store.findLowestCommonAncestor([nodeM1.nodeId, nodeM2.nodeId])?.nodeId,
          ambig12.lca?.nodeId,
        );

        // Missing node still returns disjoint_side_by_side
        const missing = store.findLowestCommonAncestorDetailed([nodeM1.nodeId, 'node_nonexistent']);
        assert.equal(missing.mode, 'disjoint_side_by_side');
        assert.equal(missing.lca, null);
        assert.deepEqual(missing.candidates, []);
      } finally {
        tm.dispose();
      }
    });
  });
});
