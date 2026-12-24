import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { SharedFolderGrant } from '@batonpass/protocol';
import { ApfsFolderTimeMachine } from '../src/apfs-clone.js';
import {
  DEFAULT_EXPLORATION_POLICY,
  EXPLORATION_ISOLATION_NOTICE,
  ExplorationSlotError,
  ExplorationSlotManager,
} from '../src/exploration-slot-manager.js';
import {
  DesiredMountTable,
  MERGE_SLOT_MOUNT_PREFIX,
  MountTableError,
  SLOT_MOUNT_PREFIX,
  SYSTEM_INBOX_MOUNT_NAME,
  SYSTEM_TOOLS_MOUNT_NAME,
} from '../src/mount-table.js';

interface TestEnv {
  tmpRoot: string;
  homeDir: string;
  toolsDir: string;
  inboxDir: string;
  projectADir: string;
  projectBDir: string;
  slotsDir: string;
  mergeStagingDir: string;
  snapshotsDir: string;
}

function withTempSlotEnv(fn: (env: TestEnv) => Promise<void> | void): Promise<void> {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-stage7-slot-')));
  const homeDir = path.join(tmpRoot, 'home');
  const toolsDir = path.join(tmpRoot, 'vm-tools');
  const inboxDir = path.join(homeDir, 'Library', 'Caches', 'BatonPass', 'membrane-inbox', 'vm-1');
  const projectADir = path.join(homeDir, 'Workspaces', 'project-alpha');
  const projectBDir = path.join(homeDir, 'Workspaces', 'project-beta');
  const slotsDir = path.join(homeDir, '.batonpass', 'exploration-slots');
  const mergeStagingDir = path.join(homeDir, '.batonpass', 'merge-staging');
  const snapshotsDir = path.join(homeDir, '.batonpass', 'snapshots');

  for (const d of [homeDir, toolsDir, inboxDir, projectADir, projectBDir, mergeStagingDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.mkdirSync(path.join(projectADir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(projectADir, 'route.md'), '# Route\nMain gate 8 min\n', 'utf8');
  fs.writeFileSync(
    path.join(projectADir, 'sub', 'config.json'),
    JSON.stringify({ arrival: '09:00', entrance: 'front' }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(projectBDir, 'notes.txt'), 'Beta baseline\n', 'utf8');

  return Promise.resolve()
    .then(() =>
      fn({
        tmpRoot,
        homeDir,
        toolsDir,
        inboxDir,
        projectADir,
        projectBDir,
        slotsDir,
        mergeStagingDir,
        snapshotsDir,
      }),
    )
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

function makeGrant(
  id: string,
  hostPath: string,
  mountName: string,
  overrides: Partial<SharedFolderGrant> = {},
): SharedFolderGrant {
  return {
    id,
    hostPath,
    mountName,
    mode: 'rw',
    enabled: true,
    addedAt: 1_760_000_000_000,
    lastSnapshotId: null,
    lastSnapshotAt: null,
    ...overrides,
  };
}

describe('Stage 7: DesiredMountTable (unified generation-monotonic VirtioFS mount table)', () => {
  it('unifies system mounts, user shares, explore slots, and merge slots without crowding each other out', async () => {
    await withTempSlotEnv((env) => {
      const slotWork1 = path.join(env.slotsDir, 'slot_1', 'work');
      const mergeWork1 = path.join(env.mergeStagingDir, 'merge_1', 'root');
      fs.mkdirSync(slotWork1, { recursive: true });
      fs.mkdirSync(mergeWork1, { recursive: true });

      const table = new DesiredMountTable({
        homeDir: env.homeDir,
        protectedRoots: [env.slotsDir, env.mergeStagingDir],
        systemToolsPath: env.toolsDir,
        systemInboxPath: env.inboxDir,
      });

      assert.equal(table.getMountGeneration(), 2);

      // 1. Sync initial user_share
      const snap1 = table.syncUserShares([
        { mountName: 'project-alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_a' },
      ]);
      assert.equal(snap1.mountGeneration, 3);
      assert.equal(snap1.grantGeneration, 1);

      // 2. Dynamically register an explore_slot and a merge_slot -> user_share & system mounts stay intact!
      const expRes = table.registerExploreSlot({
        slotId: 'slot_alpha_1',
        hostPath: slotWork1,
        grantId: 'fld_a',
        branchId: 'br_exp_1',
        grantGeneration: snap1.grantGeneration,
      });
      assert.ok(expRes.entry.mountName.startsWith(SLOT_MOUNT_PREFIX));
      assert.equal(expRes.snapshot.mountGeneration, 4);

      const mrgRes = table.registerMergeSlot({
        slotId: 'mslot_1',
        hostPath: mergeWork1,
        grantId: 'fld_a',
        grantGeneration: snap1.grantGeneration,
      });
      assert.ok(mrgRes.entry.mountName.startsWith(MERGE_SLOT_MOUNT_PREFIX));
      assert.equal(mrgRes.snapshot.mountGeneration, 5);

      // 3. Updating user_share list (adding project-beta, flipping alpha to RO) MUST NOT drop active slots or system mounts!
      const snapAfterUserSync = table.syncUserShares([
        { mountName: 'project-alpha', hostPath: env.projectADir, readOnly: true, grantId: 'fld_a' },
        { mountName: 'project-beta', hostPath: env.projectBDir, readOnly: false, grantId: 'fld_b' },
      ]);
      assert.equal(snapAfterUserSync.mountGeneration, 6);
      assert.equal(snapAfterUserSync.grantGeneration, 2);

      const allKinds = new Set(snapAfterUserSync.entries.map((e) => e.kind));
      assert.deepEqual(
        allKinds,
        new Set(['system_tools', 'system_inbox', 'user_share', 'explore_slot', 'merge_slot']),
      );
      assert.equal(snapAfterUserSync.entries.length, 6);
      assert.ok(table.getEntryBySlotId('slot_alpha_1'));
      assert.ok(table.getEntryBySlotId('mslot_1'));

      // 4. toVmHostShares() returns complete vm.set_folders payload (omitting BatonPass Tools by default)
      const vmShares = table.toVmHostShares();
      const vmNames = vmShares.map((s) => s.mountName);
      assert.ok(vmNames.includes('project-alpha'));
      assert.ok(vmNames.includes('project-beta'));
      assert.ok(vmNames.includes(expRes.entry.mountName));
      assert.ok(vmNames.includes(mrgRes.entry.mountName));
      assert.ok(vmNames.includes(SYSTEM_INBOX_MOUNT_NAME));
      assert.ok(!vmNames.includes(SYSTEM_TOOLS_MOUNT_NAME));

      const vmSharesWithTools = table.toVmHostShares({ includeSystemTools: true });
      assert.ok(vmSharesWithTools.some((s) => s.mountName === SYSTEM_TOOLS_MOUNT_NAME && s.readOnly));

      // 5. toPublicViews() strictly strips hostPath and exposes guestPath for all entries
      const publicViews = table.toPublicViews();
      assert.equal(publicViews.length, 6);
      for (const pv of publicViews) {
        assert.equal(pv.guestPath, `/Volumes/My Shared Files/${pv.mountName}`);
        assert.equal('hostPath' in (pv as unknown as Record<string, unknown>), false);
      }
      const serialized = JSON.stringify(publicViews);
      assert.equal(serialized.includes(env.tmpRoot), false);
      assert.equal(serialized.includes('hostPath'), false);
    });
  });

  it('rejects out-of-order / stale generations so older updates never overwrite newer state', async () => {
    await withTempSlotEnv((env) => {
      const table = new DesiredMountTable({ homeDir: env.homeDir });

      table.syncUserShares([
        { mountName: 'alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_a' },
      ]); // gen 1
      table.syncUserShares([
        { mountName: 'alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_a' },
        { mountName: 'beta', hostPath: env.projectBDir, readOnly: true, grantId: 'fld_b' },
      ]); // gen 2
      const slotWork = path.join(env.slotsDir, 'slot_g3', 'work');
      fs.mkdirSync(slotWork, { recursive: true });
      table.registerExploreSlot({ slotId: 'slot_g3', hostPath: slotWork }); // gen 3

      assert.equal(table.getMountGeneration(), 3);
      // Stale dispatches gen 1 & gen 2 are superseded by current gen 3
      assert.equal(table.shouldApplyGeneration(1), false);
      assert.equal(table.shouldApplyGeneration(2), false);
      assert.equal(table.shouldApplyGeneration(3), true);

      // Confirm gen 3 first
      const ack3 = table.applyRemoteAck(3);
      assert.equal(ack3.accepted, true);
      assert.equal(ack3.synced, true);
      assert.equal(table.getLastAckedGeneration(), 3);

      // Late gen 1, gen 2, or duplicate gen 3 MUST be rejected
      const staleAck2 = table.applyRemoteAck(2);
      assert.equal(staleAck2.accepted, false);
      assert.equal(staleAck2.stale, true);
      assert.equal(table.getLastAckedGeneration(), 3);

      const dupAck3 = table.applyRemoteAck(3);
      assert.equal(dupAck3.accepted, false);
      assert.equal(dupAck3.stale, true);

      assert.equal(table.shouldApplyGeneration(0), false);
      assert.equal(table.shouldApplyGeneration(-1), false);
      assert.equal(table.shouldApplyGeneration(2), false);
      assert.equal(table.shouldApplyGeneration(3), false);

      // Future unknown ack > mountGeneration is also rejected
      const futureAck = table.applyRemoteAck(99);
      assert.equal(futureAck.accepted, false);
      assert.equal(table.getLastAckedGeneration(), 3);

      // Decreasing grantGeneration is rejected
      assert.throws(
        () => table.bumpGrantGeneration(1),
        (err: unknown) => err instanceof MountTableError && err.code === 'STALE_GENERATION',
      );
    });
  });

  it('never reuses retired opaque slot mount IDs and rejects non-opaque slot names', async () => {
    await withTempSlotEnv((env) => {
      const work1 = path.join(env.slotsDir, 'slot_r1', 'work');
      const work2 = path.join(env.slotsDir, 'slot_r2', 'work');
      fs.mkdirSync(work1, { recursive: true });
      fs.mkdirSync(work2, { recursive: true });

      const table = new DesiredMountTable({
        homeDir: env.homeDir,
        protectedRoots: [env.slotsDir],
      });

      // Reject non-opaque / wrong-prefix slot names
      assert.throws(
        () =>
          table.registerExploreSlot({
            slotId: 'slot_bad',
            mountName: 'Branch-B-0002__workspace',
            hostPath: work1,
          }),
        (err: unknown) => err instanceof MountTableError && err.code === 'INVALID_MOUNT_NAME',
      );
      assert.throws(
        () =>
          table.registerMergeSlot({
            slotId: 'mslot_bad',
            mountName: 'bp-slot-abcd1234',
            hostPath: work1,
          }),
        (err: unknown) => err instanceof MountTableError && err.code === 'INVALID_MOUNT_NAME',
      );

      // Register valid opaque slot -> unregister -> permanently retired
      const reg = table.registerExploreSlot({
        slotId: 'slot_r1',
        mountName: 'bp-slot-deadbeef',
        hostPath: work1,
      });
      assert.equal(reg.entry.mountName, 'bp-slot-deadbeef');

      const unreg = table.unregisterSlot('slot_r1');
      assert.equal(unreg.removed?.mountName, 'bp-slot-deadbeef');
      assert.equal(table.isMountNameRetired('bp-slot-deadbeef'), true);
      assert.ok(table.getRetiredMountNames().includes('bp-slot-deadbeef'));

      // Re-using retired mountName MUST throw RETIRED_MOUNT_NAME
      assert.throws(
        () =>
          table.registerExploreSlot({
            slotId: 'slot_r2',
            mountName: 'bp-slot-deadbeef',
            hostPath: work2,
          }),
        (err: unknown) => err instanceof MountTableError && err.code === 'RETIRED_MOUNT_NAME',
      );
    });
  });

  it('rejects symlink escapes, parent/child overlaps, protected root exposure, reserved names, and Library/Caches slots', async () => {
    await withTempSlotEnv((env) => {
      const customStagingRoot = path.join(env.homeDir, 'Workspaces', 'internal-staging');
      const customStagingChild = path.join(customStagingRoot, 'job-1');
      const nestedChildOfAlpha = path.join(env.projectADir, 'sub');
      const parentOfAlpha = path.join(env.homeDir, 'Workspaces');
      const symlinkToAlpha = path.join(env.homeDir, 'Workspaces', 'alpha-link');
      const intermediateSymlinkDir = path.join(env.homeDir, 'Workspaces', 'escape-hop');
      const cachesSlotDir = path.join(env.homeDir, 'Library', 'Caches', 'BatonPass', 'bad-slot');
      fs.mkdirSync(customStagingChild, { recursive: true });
      fs.mkdirSync(cachesSlotDir, { recursive: true });
      fs.symlinkSync(env.projectADir, symlinkToAlpha);
      fs.symlinkSync(env.projectADir, intermediateSymlinkDir);

      const table = new DesiredMountTable({
        homeDir: env.homeDir,
        protectedRoots: [env.slotsDir, customStagingRoot],
        systemInboxPath: env.inboxDir,
      });

      // 1. Reserved system names & slot prefixes blocked for user_share
      for (const badName of [
        'BatonPass Inbox',
        'batonpass inbox',
        'BatonPass Tools',
        'BATONPASS TOOLS',
        'bp-slot-abc12345',
        'bp-merge-abc12345',
      ]) {
        assert.throws(
          () =>
            table.syncUserShares([
              { mountName: badName, hostPath: env.projectADir, readOnly: true },
            ]),
          (err: unknown) => err instanceof MountTableError && err.code === 'RESERVED_MOUNT_NAME',
          `Expected reserved mountName "${badName}" to be rejected`,
        );
      }

      // 2. Direct symlink & intermediate symlink component rejected
      assert.throws(
        () =>
          table.syncUserShares([
            { mountName: 'symlink-alpha', hostPath: symlinkToAlpha, readOnly: true },
          ]),
        (err: unknown) => err instanceof MountTableError && err.code === 'SYMLINK_ESCAPE',
      );
      assert.throws(
        () =>
          table.syncUserShares([
            { mountName: 'nested-via-link', hostPath: path.join(intermediateSymlinkDir, 'sub'), readOnly: true },
          ]),
        (err: unknown) => err instanceof MountTableError && err.code === 'SYMLINK_ESCAPE',
      );

      // 3. user_share exposing protected workspace/staging root, its child, OR its ancestor rejected!
      assert.throws(
        () =>
          table.syncUserShares([
            { mountName: 'staging-root', hostPath: customStagingRoot, readOnly: true },
          ]),
        (err: unknown) => err instanceof MountTableError && err.code === 'PROTECTED_ROOT_OVERLAP',
      );
      assert.throws(
        () =>
          table.syncUserShares([
            { mountName: 'staging-child', hostPath: customStagingChild, readOnly: true },
          ]),
        (err: unknown) => err instanceof MountTableError && err.code === 'PROTECTED_ROOT_OVERLAP',
      );
      assert.throws(
        () =>
          table.syncUserShares([
            { mountName: 'ancestor-of-staging', hostPath: parentOfAlpha, readOnly: true },
          ]),
        (err: unknown) => err instanceof MountTableError && err.code === 'PROTECTED_ROOT_OVERLAP',
      );

      // 4. Parent/child overlap between two user shares rejected atomically
      assert.throws(
        () =>
          table.syncUserShares([
            { mountName: 'alpha', hostPath: env.projectADir, readOnly: false },
            { mountName: 'alpha-sub', hostPath: nestedChildOfAlpha, readOnly: false },
          ]),
        (err: unknown) => err instanceof MountTableError && err.code === 'PATH_OVERLAP',
      );

      // 5. Slot cannot mount whole slotsDir root or Library/Caches
      fs.mkdirSync(env.slotsDir, { recursive: true });
      assert.throws(
        () =>
          table.registerExploreSlot({
            slotId: 'slot_whole_root',
            hostPath: env.slotsDir,
          }),
        (err: unknown) => err instanceof MountTableError && err.code === 'PROTECTED_ROOT_OVERLAP',
      );
      assert.throws(
        () =>
          table.registerExploreSlot({
            slotId: 'slot_in_caches',
            hostPath: cachesSlotDir,
          }),
        (err: unknown) => err instanceof MountTableError && err.code === 'UNSAFE_STORAGE_PATH',
      );
    });
  });
});

describe('Stage 7: ExplorationSlotManager (multi-Harness parallelism, Codex §1 P0 revocation, policy gates)', () => {
  it('supports two distinct Harnesses (dsh + claude-code) editing the same file in parallel with isolated baselines and zero cross-contamination', async () => {
    await withTempSlotEnv(async (env) => {
      let clock = 1_760_000_000_000;
      const grants = new Map<string, SharedFolderGrant>([
        ['fld_alpha', makeGrant('fld_alpha', env.projectADir, 'project-alpha')],
      ]);

      const table = new DesiredMountTable({
        homeDir: env.homeDir,
        systemInboxPath: env.inboxDir,
        now: () => (clock += 10),
      });
      table.syncUserShares([
        { mountName: 'project-alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_alpha' },
      ]);

      // Also test real ApfsFolderTimeMachine snapshot materialization on one slot!
      const timeMachine = new ApfsFolderTimeMachine({
        snapshotsDir: env.snapshotsDir,
        homeDir: env.homeDir,
      });
      const baseSnap = await timeMachine.createSnapshot(grants.get('fld_alpha')!, 'node-root');

      const manager = new ExplorationSlotManager({
        slotsDir: env.slotsDir,
        mountTable: table,
        timeMachine,
        resolveGrant: (id) => grants.get(id),
        initialPolicy: { enabled: true },
        now: () => (clock += 100),
      });

      try {
        // Harness 1: dsh forks from node_1 using APFS snapshot
        const slotDsh = await manager.createExplorationSlot({
          sourceGrantId: 'fld_alpha',
          baseNodeId: 'node_root_1',
          baseSnapshotId: baseSnap.snapshotId,
          branchLabel: '路线甲（DSH）',
          premise: '按楼后访客入口缩短步行段',
          taskId: 'task_visit_17',
          assignedHarness: { agentId: 'dsh-1', harness: 'dsh', model: 'gemini-2.5' },
        });

        // Harness 2: claude-code simultaneously forks from node_2
        const slotClaude = await manager.createExplorationSlot({
          sourceGrantId: 'fld_alpha',
          baseNodeId: 'node_alt_2',
          branchLabel: '路线乙（Claude Code）',
          premise: '保留正门并优化第二站衔接',
          taskId: 'task_visit_17',
          assignedHarness: { agentId: 'cc-1', harness: 'claude-code', model: 'claude-sonnet' },
        });

        // Verify distinct opaque slot IDs, branch IDs, guestPaths, zero hostPath, and honest isolation notice
        assert.notEqual(slotDsh.slotId, slotClaude.slotId);
        assert.notEqual(slotDsh.branchId, slotClaude.branchId);
        assert.notEqual(slotDsh.mountName, slotClaude.mountName);
        assert.notEqual(slotDsh.guestPath, slotClaude.guestPath);
        assert.ok(slotDsh.mountName.startsWith(SLOT_MOUNT_PREFIX));
        assert.ok(slotClaude.mountName.startsWith(SLOT_MOUNT_PREFIX));
        assert.equal(slotDsh.isolationNotice, EXPLORATION_ISOLATION_NOTICE);
        assert.equal(slotClaude.isolationNotice, EXPLORATION_ISOLATION_NOTICE);
        assert.equal('hostSlotDir' in (slotDsh as unknown as Record<string, unknown>), false);
        assert.equal('hostPath' in (slotDsh as unknown as Record<string, unknown>), false);
        assert.equal(JSON.stringify(slotDsh).includes(env.tmpRoot), false);
        assert.equal(JSON.stringify(slotClaude).includes(env.tmpRoot), false);

        // Both slots + user share + system inbox coexist cleanly in DesiredMountTable
        const vmShareNames = table.toVmHostShares().map((s) => s.mountName);
        assert.ok(vmShareNames.includes('project-alpha'));
        assert.ok(vmShareNames.includes(SYSTEM_INBOX_MOUNT_NAME));
        assert.ok(vmShareNames.includes(slotDsh.mountName));
        assert.ok(vmShareNames.includes(slotClaude.mountName));

        // Parallel edits to the EXACT SAME filename (`route.md`) + distinct extra files
        const dshDir = manager.getSlotHostDir(slotDsh.slotId)!;
        const claudeDir = manager.getSlotHostDir(slotClaude.slotId)!;
        assert.ok(dshDir && claudeDir && dshDir !== claudeDir);

        fs.writeFileSync(path.join(dshDir, 'route.md'), '# Route\nBack visitor gate 3 min (dsh)\n', 'utf8');
        fs.writeFileSync(path.join(dshDir, 'dsh-only.txt'), 'created by dsh\n', 'utf8');

        fs.writeFileSync(path.join(claudeDir, 'route.md'), '# Route\nFront gate + stop2 shuttle (claude-code)\n', 'utf8');
        fs.writeFileSync(path.join(claudeDir, 'claude-only.txt'), 'created by claude-code\n', 'utf8');
        fs.unlinkSync(path.join(claudeDir, 'sub', 'config.json'));

        // Live original folder is 100% untouched!
        assert.equal(
          fs.readFileSync(path.join(env.projectADir, 'route.md'), 'utf8'),
          '# Route\nMain gate 8 min\n',
        );
        assert.ok(fs.existsSync(path.join(env.projectADir, 'sub', 'config.json')));

        // Each slot's content stayed completely isolated
        assert.match(fs.readFileSync(path.join(dshDir, 'route.md'), 'utf8'), /Back visitor gate 3 min/);
        assert.match(fs.readFileSync(path.join(claudeDir, 'route.md'), 'utf8'), /stop2 shuttle/);

        // Independent per-slot baseline change inspection (ZERO cross-baseline contamination!)
        const diffDsh = await manager.inspectSlotChanges(slotDsh.slotId);
        assert.deepEqual(diffDsh.added, ['dsh-only.txt']);
        assert.deepEqual(diffDsh.modified, ['route.md']);
        assert.deepEqual(diffDsh.deleted, []);
        assert.equal(diffDsh.changedFileCount, 2);
        assert.equal(diffDsh.branchId, slotDsh.branchId);

        const diffClaude = await manager.inspectSlotChanges(slotClaude.slotId);
        assert.deepEqual(diffClaude.added, ['claude-only.txt']);
        assert.deepEqual(diffClaude.modified, ['route.md']);
        assert.deepEqual(diffClaude.deleted, ['sub/config.json']);
        assert.equal(diffClaude.changedFileCount, 3);
        assert.equal(diffClaude.branchId, slotClaude.branchId);

        // Seal checkpoint on dsh slot -> does NOT affect claude-code slot baseline!
        const sealedDsh = await manager.sealSlotCheckpoint(slotDsh.slotId, 'DSH 第一轮结果');
        assert.ok(sealedDsh.checkpointId.startsWith('chk_'));
        assert.equal(sealedDsh.slot.lastSealedNodeId, sealedDsh.checkpointId);
        assert.deepEqual(sealedDsh.diff.modified, ['route.md']);
        assert.deepEqual(sealedDsh.diff.added, ['dsh-only.txt']);

        const sealedDir = manager.getSealedCheckpointDir(slotDsh.slotId, sealedDsh.checkpointId);
        assert.ok(sealedDir && fs.existsSync(path.join(sealedDir, 'dsh-only.txt')));

        // Incremental inspection since last seal shows 0 changes until new edit
        const postSealNoop = await manager.inspectSlotChanges(slotDsh.slotId, { since: 'last_seal' });
        assert.equal(postSealNoop.changedFileCount, 0);

        // Claude slot diff is still untouched and independent
        const diffClaudeAfterDshSeal = await manager.inspectSlotChanges(slotClaude.slotId);
        assert.deepEqual(diffClaudeAfterDshSeal.deleted, ['sub/config.json']);

        // Release dsh slot -> unmounted, final sealed ref preserved, mountName permanently retired!
        const released = manager.releaseSlot(slotDsh.slotId, 'selected_for_merge');
        assert.equal(released.slot.status, 'released');
        assert.equal(released.slot.lastSealedNodeId, sealedDsh.checkpointId);
        assert.equal(table.getEntryBySlotId(slotDsh.slotId), null);
        assert.equal(table.isMountNameRetired(slotDsh.mountName), true);
        // Claude slot remains mounted and active!
        assert.ok(table.getEntryBySlotId(slotClaude.slotId));

        // Persisted registry has 0o600 permissions inside 0o700 dir
        const regPath = path.join(env.slotsDir, 'registry.json');
        assert.equal(fs.lstatSync(env.slotsDir).mode & 0o777, 0o700);
        assert.equal(fs.lstatSync(regPath).mode & 0o777, 0o600);
      } finally {
        timeMachine.dispose();
      }
    });
  });

  it('fails closed (GRANT_REVOKED_DURING_CLONE) and cleans up temp dir without mounting on mid-clone revocation, RO downgrade, or grantGeneration change (Codex §1 P0)', async () => {
    await withTempSlotEnv(async (env) => {
      // Case 1: Grant disabled + revoked during async clone
      {
        const grants = new Map<string, SharedFolderGrant>([
          ['fld_alpha', makeGrant('fld_alpha', env.projectADir, 'project-alpha')],
        ]);
        const table = new DesiredMountTable({ homeDir: env.homeDir });
        table.syncUserShares([
          { mountName: 'project-alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_alpha' },
        ]);
        const manager = new ExplorationSlotManager({
          slotsDir: env.slotsDir,
          mountTable: table,
          resolveGrant: (id) => grants.get(id),
          initialPolicy: { enabled: true },
        });

        const mountGenBefore = table.getMountGeneration();
        await assert.rejects(
          () =>
            manager.createExplorationSlot({
              sourceGrantId: 'fld_alpha',
              baseNodeId: 'node_1',
              branchLabel: 'Revoked Mid-Clone',
              premise: 'Will be revoked during clone',
              afterCloneBeforeVerifyHook: () => {
                grants.get('fld_alpha')!.enabled = false;
                manager.revokeSlotsForGrant('fld_alpha', table.getGrantGeneration() + 1);
              },
            }),
          (err: unknown) =>
            err instanceof ExplorationSlotError && err.code === 'GRANT_REVOKED_DURING_CLONE',
        );

        // Zero active slots, zero mounted explore slots, zero leftover `.staging-*` or slot dirs!
        assert.equal(manager.listSlots().length, 0);
        assert.equal(
          table.snapshot().entries.filter((e) => e.kind === 'explore_slot').length,
          0,
        );
        assert.equal(table.getMountGeneration(), mountGenBefore);
        const dirEntries = fs.readdirSync(env.slotsDir).filter((n) => n !== 'registry.json');
        assert.deepEqual(dirEntries, []);
      }

      // Case 2: Grant downgraded rw -> ro during clone
      {
        const grants = new Map<string, SharedFolderGrant>([
          ['fld_beta', makeGrant('fld_beta', env.projectBDir, 'project-beta')],
        ]);
        const table = new DesiredMountTable({ homeDir: env.homeDir });
        table.syncUserShares([
          { mountName: 'project-beta', hostPath: env.projectBDir, readOnly: false, grantId: 'fld_beta' },
        ]);
        const manager = new ExplorationSlotManager({
          slotsDir: path.join(env.homeDir, '.batonpass', 'exploration-slots-ro-test'),
          mountTable: table,
          resolveGrant: (id) => grants.get(id),
          initialPolicy: { enabled: true },
        });

        await assert.rejects(
          () =>
            manager.createExplorationSlot({
              sourceGrantId: 'fld_beta',
              baseNodeId: 'node_2',
              branchLabel: 'Downgraded RO',
              premise: 'Grant flips to RO mid-clone',
              afterCloneBeforeVerifyHook: () => {
                grants.get('fld_beta')!.mode = 'ro';
              },
            }),
          (err: unknown) =>
            err instanceof ExplorationSlotError && err.code === 'GRANT_REVOKED_DURING_CLONE',
        );
        assert.equal(manager.listSlots().length, 0);
        assert.equal(
          table.snapshot().entries.filter((e) => e.kind === 'explore_slot').length,
          0,
        );
      }

      // Case 3: Active slots revoked via revokeSlotsForGrant immediately invalidate leases and unmount
      {
        const grants = new Map<string, SharedFolderGrant>([
          ['fld_alpha', makeGrant('fld_alpha', env.projectADir, 'project-alpha')],
          ['fld_beta', makeGrant('fld_beta', env.projectBDir, 'project-beta')],
        ]);
        const table = new DesiredMountTable({ homeDir: env.homeDir });
        table.syncUserShares([
          { mountName: 'project-alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_alpha' },
          { mountName: 'project-beta', hostPath: env.projectBDir, readOnly: false, grantId: 'fld_beta' },
        ]);
        const manager = new ExplorationSlotManager({
          slotsDir: path.join(env.homeDir, '.batonpass', 'exploration-slots-revoke-active'),
          mountTable: table,
          resolveGrant: (id) => grants.get(id),
          initialPolicy: { enabled: true },
        });

        const sAlpha = await manager.createExplorationSlot({
          sourceGrantId: 'fld_alpha',
          baseNodeId: 'node_a',
          branchLabel: 'Alpha Slot',
          premise: 'Test alpha',
        });
        const sBeta = await manager.createExplorationSlot({
          sourceGrantId: 'fld_beta',
          baseNodeId: 'node_b',
          branchLabel: 'Beta Slot',
          premise: 'Test beta',
        });
        assert.equal(manager.validateSlotLease(sAlpha.slotId, sAlpha.slotLeaseId).valid, true);

        const revokeRes = manager.revokeSlotsForGrant('fld_alpha', table.getGrantGeneration() + 1);
        assert.deepEqual(revokeRes.revokedSlotIds, [sAlpha.slotId]);
        assert.equal(manager.getSlot(sAlpha.slotId)?.status, 'revoked');
        assert.equal(manager.validateSlotLease(sAlpha.slotId, sAlpha.slotLeaseId).valid, false);
        assert.equal(table.getEntryBySlotId(sAlpha.slotId), null);
        assert.equal(table.isMountNameRetired(sAlpha.mountName), true);

        // Unrelated beta slot remains active and mounted!
        assert.equal(manager.getSlot(sBeta.slotId)?.status, 'active');
        assert.ok(table.getEntryBySlotId(sBeta.slotId));
      }
    });
  });

  it('enforces policy toggle (agent vs host_user), concurrent slot cap, task branch budget, multi-harness gate, Library/Caches ban, and restart persistence', async () => {
    await withTempSlotEnv(async (env) => {
      // 1. Refuse Library/Caches storage root
      assert.throws(
        () =>
          new ExplorationSlotManager({
            slotsDir: path.join(env.homeDir, 'Library', 'Caches', 'BatonPass', 'slots'),
          }),
        (err: unknown) => err instanceof ExplorationSlotError && err.code === 'UNSAFE_STORAGE_PATH',
      );

      let clock = 1_760_000_000_000;
      const grants = new Map<string, SharedFolderGrant>([
        ['fld_alpha', makeGrant('fld_alpha', env.projectADir, 'project-alpha')],
      ]);
      const table = new DesiredMountTable({ homeDir: env.homeDir, now: () => clock });
      table.syncUserShares([
        { mountName: 'project-alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_alpha' },
      ]);

      const manager = new ExplorationSlotManager({
        slotsDir: env.slotsDir,
        mountTable: table,
        resolveGrant: (id) => grants.get(id),
        now: () => clock,
      });

      // Default policy matches spec
      assert.equal(DEFAULT_EXPLORATION_POLICY.maxConcurrentSlots, 4);
      assert.equal(DEFAULT_EXPLORATION_POLICY.maxBranchesPerTask, 8);
      assert.equal(DEFAULT_EXPLORATION_POLICY.defaultSlotTtlMs, 2 * 60 * 60 * 1000);
      assert.equal(DEFAULT_EXPLORATION_POLICY.allowMultiHarnessParallel, true);
      assert.equal(manager.getPolicy().enabled, false);

      // 2. When enabled === false, agent fork is rejected while host_user explicit fork is allowed!
      await assert.rejects(
        () =>
          manager.createExplorationSlot({
            sourceGrantId: 'fld_alpha',
            baseNodeId: 'node_1',
            branchLabel: 'Agent Blocked',
            premise: 'Agent tries while disabled',
            initiatedBy: 'agent',
          }),
        (err: unknown) => err instanceof ExplorationSlotError && err.code === 'EXPLORATION_DISABLED',
      );

      const hostSlot = await manager.createExplorationSlot({
        sourceGrantId: 'fld_alpha',
        baseNodeId: 'node_1',
        branchLabel: 'Host Explicit Slot',
        premise: 'Created explicitly from trusted host UI',
        initiatedBy: 'host_user',
        taskId: 'task_budget',
        assignedHarness: { agentId: 'dsh-1', harness: 'dsh' },
      });
      assert.equal(hostSlot.status, 'active');

      // 3. Enable agent exploration with tight concurrency cap = 2, maxBranchesPerTask = 3, allowMultiHarnessParallel = false
      manager.setPolicy({
        enabled: true,
        maxConcurrentSlots: 2,
        maxBranchesPerTask: 3,
        allowMultiHarnessParallel: false,
      });

      // Different harness rejected when allowMultiHarnessParallel === false
      await assert.rejects(
        () =>
          manager.createExplorationSlot({
            sourceGrantId: 'fld_alpha',
            baseNodeId: 'node_1',
            branchLabel: 'Blocked Multi Harness',
            premise: 'Claude while dsh holds slot',
            taskId: 'task_budget',
            assignedHarness: { agentId: 'cc-1', harness: 'claude-code' },
          }),
        (err: unknown) =>
          err instanceof ExplorationSlotError && err.code === 'MULTI_HARNESS_PARALLEL_DISABLED',
      );

      // Re-enable multi-harness parallel -> 2nd slot succeeds
      manager.setPolicy({ allowMultiHarnessParallel: true });
      const slot2 = await manager.createExplorationSlot({
        sourceGrantId: 'fld_alpha',
        baseNodeId: 'node_1',
        branchLabel: 'Slot 2',
        premise: 'Second concurrent slot',
        taskId: 'task_budget',
        assignedHarness: { agentId: 'cc-1', harness: 'claude-code' },
      });
      assert.equal(slot2.status, 'active');

      // 3rd concurrent slot hits maxConcurrentSlots = 2
      await assert.rejects(
        () =>
          manager.createExplorationSlot({
            sourceGrantId: 'fld_alpha',
            baseNodeId: 'node_1',
            branchLabel: 'Slot 3 Over Cap',
            premise: 'Exceeds maxConcurrentSlots',
            taskId: 'task_budget',
          }),
        (err: unknown) =>
          err instanceof ExplorationSlotError && err.code === 'CONCURRENT_SLOT_LIMIT_EXCEEDED',
      );

      // Release slot2 -> frees 1 concurrency slot, 3rd task branch succeeds
      manager.releaseSlot(slot2.slotId, 'done');
      const slot3 = await manager.createExplorationSlot({
        sourceGrantId: 'fld_alpha',
        baseNodeId: 'node_1',
        branchLabel: 'Slot 3',
        premise: '3rd branch in task_budget',
        taskId: 'task_budget',
        ttlMs: 5_000,
      });
      assert.equal(slot3.status, 'active');

      // Release slot3 -> concurrency has room, but task_budget reached maxBranchesPerTask = 3!
      manager.releaseSlot(slot3.slotId, 'done');
      await assert.rejects(
        () =>
          manager.createExplorationSlot({
            sourceGrantId: 'fld_alpha',
            baseNodeId: 'node_1',
            branchLabel: 'Slot 4 Over Task Budget',
            premise: '4th branch in task_budget',
            taskId: 'task_budget',
          }),
        (err: unknown) =>
          err instanceof ExplorationSlotError && err.code === 'TASK_BRANCH_LIMIT_EXCEEDED',
      );

      // 4. Restart recovery: create an orphan `.staging-crash` dir, reload fresh manager & mountTable
      const orphanStaging = path.join(env.slotsDir, '.staging-slot_crashed');
      fs.mkdirSync(orphanStaging, { recursive: true });

      const table2 = new DesiredMountTable({ homeDir: env.homeDir, now: () => clock });
      table2.syncUserShares([
        { mountName: 'project-alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_alpha' },
      ]);
      const reloaded = new ExplorationSlotManager({
        slotsDir: env.slotsDir,
        mountTable: table2,
        resolveGrant: (id) => grants.get(id),
        now: () => clock,
      });

      // Orphan staging directory cleaned up automatically
      assert.equal(fs.existsSync(orphanStaging), false);
      // Policy persisted & active hostSlot rehydrated into mountTable
      assert.equal(reloaded.getPolicy().enabled, true);
      assert.equal(reloaded.getPolicy().maxConcurrentSlots, 2);
      assert.ok(table2.getEntryBySlotId(hostSlot.slotId));
      // Retired mount names persisted across restart and STILL cannot be reused!
      assert.equal(table2.isMountNameRetired(slot2.mountName), true);
      assert.equal(table2.isMountNameRetired(slot3.mountName), true);

      // TTL expiration sweeps hostSlot when clock advances past expiresAt
      clock += DEFAULT_EXPLORATION_POLICY.defaultSlotTtlMs + 10_000;
      const expired = reloaded.expireStaleSlots();
      assert.equal(expired.length, 1);
      assert.equal(expired[0]!.slotId, hostSlot.slotId);
      assert.equal(expired[0]!.status, 'expired');
      assert.equal(table2.getEntryBySlotId(hostSlot.slotId), null);
    });
  });

  it('Stage 7.3 P0-4: atomically reserves concurrency, task-branch, and harness limits BEFORE async verifyLiveContext (Codex Appendix §3)', async () => {
    await withTempSlotEnv(async (env) => {
      let clock = 1_760_000_000_000;
      const grant = makeGrant('fld_alpha', env.projectADir, 'project-alpha');

      // 1. Codex Appendix §3 exact reproduction: maxConcurrentSlots=1, maxBranchesPerTask=1, both liveCheck=false and liveCheck=true
      for (const liveCheck of [false, true]) {
        const table = new DesiredMountTable({ homeDir: env.homeDir, now: () => clock });
        const slots = new ExplorationSlotManager({
          slotsDir: path.join(env.homeDir, '.batonpass', `slots-p04-${String(liveCheck)}`),
          mountTable: table,
          resolveGrant: (id) => (id === grant.id ? grant : null),
          now: () => clock,
          initialPolicy: { enabled: true, maxConcurrentSlots: 1, maxBranchesPerTask: 1 },
          cloneDir: (src, dst) => {
            fs.cpSync(src, dst, { recursive: true });
            return 'copy_fallback';
          },
        });

        const create = () =>
          slots.createExplorationSlot({
            sourceGrantId: grant.id,
            baseNodeId: 'n1',
            taskId: 't1',
            branchLabel: 'draft',
            premise: 'room B',
            ttlMs: 1_000,
            ...(liveCheck ? { verifyLiveContext: async () => true } : {}),
          });

        const results = await Promise.allSettled([create(), create()]);
        const summary = results.map((r) =>
          r.status === 'fulfilled'
            ? 'created'
            : r.reason instanceof ExplorationSlotError
              ? r.reason.code
              : String(r.reason),
        );
        assert.deepEqual(
          summary,
          ['created', 'CONCURRENT_SLOT_LIMIT_EXCEEDED'],
          `liveCheck=${String(liveCheck)} must strictly allow only 1 slot`,
        );
        assert.equal(slots.listSlots().length, 1);
      }

      // 2. Concurrent task-branch budget enforcement with async verifyLiveContext (maxConcurrentSlots=4, maxBranchesPerTask=1)
      {
        const table = new DesiredMountTable({ homeDir: env.homeDir, now: () => clock });
        const slots = new ExplorationSlotManager({
          slotsDir: path.join(env.homeDir, '.batonpass', 'slots-p04-task-cap'),
          mountTable: table,
          resolveGrant: (id) => (id === grant.id ? grant : null),
          now: () => clock,
          initialPolicy: { enabled: true, maxConcurrentSlots: 4, maxBranchesPerTask: 1 },
          cloneDir: (src, dst) => {
            fs.cpSync(src, dst, { recursive: true });
            return 'copy_fallback';
          },
        });
        const createForTask = () =>
          slots.createExplorationSlot({
            sourceGrantId: grant.id,
            baseNodeId: 'n1',
            taskId: 'task_single_branch',
            branchLabel: 'task-cap',
            premise: 'single branch budget',
            verifyLiveContext: async () => true,
          });
        const results = await Promise.allSettled([createForTask(), createForTask()]);
        const summary = results.map((r) =>
          r.status === 'fulfilled'
            ? 'created'
            : r.reason instanceof ExplorationSlotError
              ? r.reason.code
              : String(r.reason),
        );
        assert.deepEqual(summary, ['created', 'TASK_BRANCH_LIMIT_EXCEEDED']);
      }

      // 3. Concurrent multi-harness gate + early-exit reservation release on failing verifyLiveContext
      {
        const table = new DesiredMountTable({ homeDir: env.homeDir, now: () => clock });
        const slots = new ExplorationSlotManager({
          slotsDir: path.join(env.homeDir, '.batonpass', 'slots-p04-early-exit'),
          mountTable: table,
          resolveGrant: (id) => (id === grant.id ? grant : null),
          now: () => clock,
          initialPolicy: {
            enabled: true,
            maxConcurrentSlots: 1,
            maxBranchesPerTask: 1,
            allowMultiHarnessParallel: false,
          },
          cloneDir: (src, dst) => {
            fs.cpSync(src, dst, { recursive: true });
            return 'copy_fallback';
          },
        });

        // Early-exit failure during before_prepare must release the reservation cleanly!
        await assert.rejects(
          () =>
            slots.createExplorationSlot({
              sourceGrantId: grant.id,
              baseNodeId: 'n1',
              taskId: 't_recover',
              branchLabel: 'aborted',
              premise: 'will fail live context',
              verifyLiveContext: async () => false,
            }),
          (err: unknown) =>
            err instanceof ExplorationSlotError && err.code === 'GRANT_REVOKED_DURING_CLONE',
        );

        // Next call immediately succeeds because reservation was returned in finally
        const okSlot = await slots.createExplorationSlot({
          sourceGrantId: grant.id,
          baseNodeId: 'n1',
          taskId: 't_recover',
          branchLabel: 'recovered',
          premise: 'succeeds after failed reservation',
          verifyLiveContext: async () => true,
        });
        assert.equal(okSlot.status, 'active');

        // Different harness blocked concurrently even when maxConcurrentSlots=2
        slots.setPolicy({ maxConcurrentSlots: 2, maxBranchesPerTask: 4 });
        const secondTable = new DesiredMountTable({ homeDir: env.homeDir, now: () => clock });
        const multiGateSlots = new ExplorationSlotManager({
          slotsDir: path.join(env.homeDir, '.batonpass', 'slots-p04-multi-harness'),
          mountTable: secondTable,
          resolveGrant: (id) => (id === grant.id ? grant : null),
          now: () => clock,
          initialPolicy: {
            enabled: true,
            maxConcurrentSlots: 2,
            maxBranchesPerTask: 4,
            allowMultiHarnessParallel: false,
          },
          cloneDir: (src, dst) => {
            fs.cpSync(src, dst, { recursive: true });
            return 'copy_fallback';
          },
        });
        const rMulti = await Promise.allSettled([
          multiGateSlots.createExplorationSlot({
            sourceGrantId: grant.id,
            baseNodeId: 'n1',
            branchLabel: 'dsh-branch',
            premise: 'dsh',
            assignedHarness: { agentId: 'dsh-1', harness: 'dsh' },
            verifyLiveContext: async () => true,
          }),
          multiGateSlots.createExplorationSlot({
            sourceGrantId: grant.id,
            baseNodeId: 'n1',
            branchLabel: 'cc-branch',
            premise: 'claude',
            assignedHarness: { agentId: 'cc-1', harness: 'claude-code' },
            verifyLiveContext: async () => true,
          }),
        ]);
        assert.equal(rMulti[0]!.status, 'fulfilled');
        assert.equal(rMulti[1]!.status, 'rejected');
        assert.ok(
          rMulti[1]!.status === 'rejected' &&
            rMulti[1]!.reason instanceof ExplorationSlotError &&
            rMulti[1]!.reason.code === 'MULTI_HARNESS_PARALLEL_DISABLED',
        );
      }
    });
  });

  it('Stage 7.3 P0-5: safely seals expired slots without expanding Guest mount access, verifies real uncommitted changes, and preserves bidirectional TimeMachine snapshot aliases across restarts', async () => {
    await withTempSlotEnv(async (env) => {
      let clock = 1_760_000_000_000;
      const grants = new Map<string, SharedFolderGrant>([
        ['fld_alpha', makeGrant('fld_alpha', env.projectADir, 'project-alpha')],
      ]);
      const table = new DesiredMountTable({ homeDir: env.homeDir, now: () => clock });
      table.syncUserShares([
        { mountName: 'project-alpha', hostPath: env.projectADir, readOnly: false, grantId: 'fld_alpha' },
      ]);
      const slots = new ExplorationSlotManager({
        slotsDir: env.slotsDir,
        mountTable: table,
        resolveGrant: (id) => grants.get(id),
        now: () => clock,
        initialPolicy: { enabled: true, maxConcurrentSlots: 4, maxBranchesPerTask: 8 },
        cloneDir: (src, dst) => {
          fs.cpSync(src, dst, { recursive: true });
          return 'copy_fallback';
        },
      });

      const slot = await slots.createExplorationSlot({
        sourceGrantId: 'fld_alpha',
        baseNodeId: 'node_base',
        taskId: 't_p05',
        branchLabel: 'draft-ttl',
        premise: 'room B',
        ttlMs: 1_000,
      });

      // 1. hasUncommittedChanges verifies real disk content vs baseline-manifest.json
      assert.equal(await slots.hasUncommittedChanges(slot.slotId), false);
      const workDir = slots.getSlotHostDir(slot.slotId)!;
      const routePath = path.join(workDir, 'route.md');
      const originalContent = fs.readFileSync(routePath, 'utf8');
      fs.writeFileSync(routePath, 'edited after creation\n', 'utf8');
      assert.equal(await slots.hasUncommittedChanges(slot.slotId), true);

      // Reverting back to baseline bytes returns false
      fs.writeFileSync(routePath, originalContent, 'utf8');
      assert.equal(await slots.hasUncommittedChanges(slot.slotId), false);

      // Re-apply edit before TTL expires
      fs.writeFileSync(routePath, 'edited before TTL expiry\n', 'utf8');
      assert.equal(await slots.hasUncommittedChanges(slot.slotId), true);

      // 2. Codex Appendix §3: Advance clock past TTL -> sealSlotCheckpoint safely preserves edits
      //    while keeping the slot expired & unmounted (zero Guest mount expansion!)
      clock += 1_001;
      const sealedAfterTtl = await slots.sealSlotCheckpoint(slot.slotId, 'save');
      assert.equal(sealedAfterTtl.slot.status, 'expired');
      assert.equal(sealedAfterTtl.slot.lastSealedNodeId, sealedAfterTtl.checkpointId);
      assert.deepEqual(sealedAfterTtl.diff.modified, ['route.md']);
      assert.equal(table.getEntryBySlotId(slot.slotId), null, 'Expired slot must stay unmounted in DesiredMountTable');
      assert.equal(slots.validateSlotLease(slot.slotId, slot.slotLeaseId).valid, false);

      const sealedDir = slots.getSealedCheckpointDir(slot.slotId, sealedAfterTtl.checkpointId);
      assert.ok(sealedDir);
      assert.equal(fs.readFileSync(path.join(sealedDir, 'route.md'), 'utf8'), 'edited before TTL expiry\n');
      assert.equal(await slots.hasUncommittedChanges(slot.slotId, { since: 'last_seal' }), false);

      // 3. Bidirectional TimeMachine snapshot alias registration survives restart even after TimeMachine pruning!
      const tmSnapId = 'snap_1760000001001_a1b2c3d4';
      slots.registerTimeMachineSnapshotAlias(slot.slotId, sealedAfterTtl.checkpointId, tmSnapId);
      assert.equal(slots.findSealedCheckpointDir(sealedAfterTtl.checkpointId), sealedDir);
      assert.equal(slots.findSealedCheckpointDir(tmSnapId), sealedDir);
      assert.equal(slots.findSealedCheckpointDir(tmSnapId, slot.slotId), sealedDir);
      assert.equal(slots.getSealedCheckpointDir(slot.slotId, tmSnapId), sealedDir);
      assert.deepEqual(slots.resolveTimeMachineSnapshotAlias(tmSnapId), {
        slotId: slot.slotId,
        checkpointId: sealedAfterTtl.checkpointId,
        tmSnapshotId: tmSnapId,
      });
      assert.deepEqual(slots.resolveTimeMachineSnapshotAlias(sealedAfterTtl.checkpointId), {
        slotId: slot.slotId,
        checkpointId: sealedAfterTtl.checkpointId,
        tmSnapshotId: tmSnapId,
      });

      // Reload from disk -> alias & expired sealed checkpoint still resolve cleanly!
      const reloadedTable = new DesiredMountTable({ homeDir: env.homeDir, now: () => clock });
      const reloaded = new ExplorationSlotManager({
        slotsDir: env.slotsDir,
        mountTable: reloadedTable,
        resolveGrant: (id) => grants.get(id),
        now: () => clock,
      });
      assert.equal(reloaded.findSealedCheckpointDir(tmSnapId), sealedDir);
      assert.equal(reloaded.findSealedCheckpointDir(sealedAfterTtl.checkpointId), sealedDir);

      // 4. Fail-closed checks:
      //    (a) If source grant is disabled/revoked, even an expired slot CANNOT be sealed!
      grants.get('fld_alpha')!.enabled = false;
      await assert.rejects(
        () => reloaded.sealSlotCheckpoint(slot.slotId, 'should-fail-grant-disabled'),
        (err: unknown) => err instanceof ExplorationSlotError && err.code === 'SLOT_NOT_ACTIVE',
      );

      //    (b) Unknown slot throws SLOT_NOT_FOUND; unverifiable/missing workDir returns true (fail-closed)
      await assert.rejects(
        () => reloaded.hasUncommittedChanges('slot_does_not_exist'),
        (err: unknown) => err instanceof ExplorationSlotError && err.code === 'SLOT_NOT_FOUND',
      );
      fs.rmSync(workDir, { recursive: true, force: true });
      assert.equal(await reloaded.hasUncommittedChanges(slot.slotId), true);
    });
  });
});
