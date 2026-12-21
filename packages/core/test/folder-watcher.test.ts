import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { FolderChangeWatchItem, SharedFolderGrant } from '@batonpass/protocol';
import { ApfsFolderTimeMachine } from '../src/apfs-clone.js';
import { isGitWatchPath, SharedFolderChangeRadar } from '../src/folder-watcher.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  pollMs = 40,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(pollMs);
  }
  return predicate();
}

describe('SharedFolderChangeRadar (FSEvents live diff radar, .git ignore & zero-leak disposal)', () => {
  it('classifies .git watch event paths accurately', () => {
    assert.equal(isGitWatchPath('.git'), true);
    assert.equal(isGitWatchPath('.GIT'), true);
    assert.equal(isGitWatchPath('.git/HEAD'), true);
    assert.equal(isGitWatchPath('nested/.Git/index'), true);
    assert.equal(isGitWatchPath('.git/objects/ab/cdef'), true);
    assert.equal(isGitWatchPath('nested/.git/index'), true);
    assert.equal(isGitWatchPath('src/git.ts'), false);
    assert.equal(isGitWatchPath('.gitignore'), false);
    assert.equal(isGitWatchPath(null), false);
    assert.equal(isGitWatchPath(undefined), false);
  });

  it('watches only enabled RW grants with snapshots, ignores .git edits, detects live FSEvents changes, and cleans up on stopAll', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-radar-'));
    let radar: SharedFolderChangeRadar | null = null;
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const rwDir = path.join(fakeHome, 'project-rw');
      const roDir = path.join(fakeHome, 'project-ro');
      const snapsDir = path.join(tmpRoot, 'snapshots');

      fs.mkdirSync(path.join(rwDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(rwDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(rwDir, 'app.txt'), 'hello-v1\n');
      fs.mkdirSync(roDir, { recursive: true });
      fs.writeFileSync(path.join(roDir, 'readonly.txt'), 'ro\n');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        homeDir: fakeHome,
      });

      const rwGrant: SharedFolderGrant = {
        id: 'grant_rw_1',
        hostPath: rwDir,
        mountName: 'project-rw',
        mode: 'rw',
        enabled: true,
        addedAt: Date.now(),
      };
      const roGrant: SharedFolderGrant = {
        id: 'grant_ro_1',
        hostPath: roDir,
        mountName: 'project-ro',
        mode: 'ro',
        enabled: true,
        addedAt: Date.now(),
        lastSnapshotId: 'snap_unused',
      };
      const noSnapGrant: SharedFolderGrant = {
        id: 'grant_nosnap_1',
        hostPath: roDir,
        mountName: 'no-snap',
        mode: 'rw',
        enabled: true,
        addedAt: Date.now(),
      };

      const snap1 = await tm.createSnapshot(rwGrant, 'baseline');
      rwGrant.lastSnapshotId = snap1.snapshotId;
      rwGrant.lastSnapshotAt = snap1.createdAt;

      const observedCallbacks: FolderChangeWatchItem[][] = [];
      radar = new SharedFolderChangeRadar({
        debounceMs: 80,
        onChange: (items) => {
          observedCallbacks.push(items);
        },
      });

      // 1. Only eligible enabled RW grant with snapshot is watched
      radar.syncGrants([rwGrant, roGrant, noSnapGrant], tm);
      assert.deepEqual(radar.getWatchedGrantIds(), ['grant_rw_1']);
      assert.deepEqual(radar.getChanges(), []);
      assert.equal(radar.getTotalChangedCount(), 0);

      // 2. Edits inside .git/ are ignored
      fs.writeFileSync(path.join(rwDir, '.git', 'HEAD'), 'ref: refs/heads/dev\n');
      fs.writeFileSync(path.join(rwDir, '.git', 'index.lock'), 'tmp');
      await sleep(220);
      assert.equal(radar.getTotalChangedCount(), 0);
      assert.deepEqual(radar.getChanges(), []);

      // 3. Real file changes are detected automatically via FSEvents + debounce
      fs.writeFileSync(path.join(rwDir, 'new-file.txt'), 'added-by-agent\n');
      fs.writeFileSync(path.join(rwDir, 'app.txt'), 'hello-v2-modified\n');

      const detected = await waitForCondition(
        () => radar!.getTotalChangedCount() === 2 && observedCallbacks.length > 0,
        3000,
      );
      assert.equal(detected, true, 'FSEvents radar should detect added + modified files');

      const items = radar.getChanges();
      assert.equal(items.length, 1);
      assert.equal(items[0]?.grantId, 'grant_rw_1');
      assert.equal(items[0]?.added, 1);
      assert.equal(items[0]?.modified, 1);
      assert.equal(items[0]?.deleted, 0);
      assert.equal(items[0]?.changedCount, 2);
      assert.equal(items[0]?.skippedGit, true);

      // 4. Taking a fresh snapshot & syncing clears changes and fires onChange([])
      const snap2 = await tm.createSnapshot(rwGrant, 'after-review');
      rwGrant.lastSnapshotId = snap2.snapshotId;
      rwGrant.lastSnapshotAt = snap2.createdAt;
      radar.syncGrants([rwGrant, roGrant], tm);
      assert.equal(radar.getTotalChangedCount(), 0);
      assert.deepEqual(radar.getChanges(), []);
      assert.deepEqual(observedCallbacks.at(-1), []);

      // 5. refreshNow detects edits immediately without waiting for debounce
      fs.unlinkSync(path.join(rwDir, 'new-file.txt'));
      const refreshed = radar.refreshNow(rwGrant.id);
      assert.equal(refreshed.length, 1);
      assert.equal(refreshed[0]?.deleted, 1);
      assert.equal(radar.getTotalChangedCount(), 1);

      // 6. Switching grant to RO disposes watcher and clears changes
      const switchedRo: SharedFolderGrant = { ...rwGrant, mode: 'ro' };
      radar.syncGrants([switchedRo], tm);
      assert.deepEqual(radar.getWatchedGrantIds(), []);
      assert.equal(radar.getTotalChangedCount(), 0);

      // 7. Re-enable RW, then stopAll ensures zero watchers and no post-stop callbacks
      radar.syncGrants([rwGrant], tm);
      assert.deepEqual(radar.getWatchedGrantIds(), ['grant_rw_1']);
      const countBeforeStop = observedCallbacks.length;
      radar.stopAll();
      assert.deepEqual(radar.getWatchedGrantIds(), []);
      fs.writeFileSync(path.join(rwDir, 'post-stop.txt'), 'should-not-fire');
      await sleep(200);
      assert.equal(observedCallbacks.length, countBeforeStop);
    } finally {
      radar?.stopAll();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports Tier-1 incremental async refresh (refreshNowAsync + getCachedDiff) on CAS snapshots with zero main-thread blocking', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-radar-cas-'));
    let radar: SharedFolderChangeRadar | null = null;
    let tm: ApfsFolderTimeMachine | null = null;
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const casDir = path.join(fakeHome, 'cas-project');
      const snapsDir = path.join(tmpRoot, 'snapshots');
      fs.mkdirSync(casDir, { recursive: true });
      fs.writeFileSync(path.join(casDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
      fs.writeFileSync(path.join(casDir, 'util.ts'), 'export const u = 1;\n', 'utf8');

      tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        homeDir: fakeHome,
        cloneBinaryPath: '/nonexistent/force-node-fallback',
        defaultStorageMode: 'cas_manifest',
      });
      const grant: SharedFolderGrant = {
        id: 'grant_cas_radar',
        hostPath: casDir,
        mountName: 'cas-project',
        mode: 'rw',
        enabled: true,
        addedAt: Date.now(),
      };
      const snap = await tm.createSnapshot(grant, 'cas-base');
      grant.lastSnapshotId = snap.snapshotId;
      grant.lastSnapshotAt = snap.createdAt;

      radar = new SharedFolderChangeRadar({ debounceMs: 50 });
      radar.syncGrants([grant], tm);
      await radar.refreshNowAsync(grant.id);
      assert.deepEqual(radar.getCachedDiff(grant.id), {
        added: [],
        modified: [],
        deleted: [],
        skippedGit: true,
      });

      // Modify 1 file and add 1 file -> Tier-1 FSEvents + async refresh updates cachedDiff cleanly
      fs.writeFileSync(path.join(casDir, 'index.ts'), 'export const v = 2;\n', 'utf8');
      fs.writeFileSync(path.join(casDir, 'extra.ts'), 'export const e = 3;\n', 'utf8');

      const caught = await waitForCondition(
        () => radar!.getTotalChangedCount() === 2,
        3000,
      );
      assert.equal(caught, true, 'Tier-1 incremental radar should detect CAS snapshot changes');

      const cached = radar.getCachedDiff(grant.id);
      assert.deepEqual(cached, {
        added: ['extra.ts'],
        modified: ['index.ts'],
        deleted: [],
        skippedGit: true,
      });

      // Delete util.ts -> refreshNowAsync reflects all 3
      fs.unlinkSync(path.join(casDir, 'util.ts'));
      const refreshed = await radar.refreshNowAsync(grant.id);
      assert.equal(refreshed.length, 1);
      assert.equal(refreshed[0]?.added, 1);
      assert.equal(refreshed[0]?.modified, 1);
      assert.equal(refreshed[0]?.deleted, 1);
    } finally {
      radar?.stopAll();
      tm?.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
