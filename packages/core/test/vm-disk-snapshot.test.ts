import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { VmDiskSnapshotManager } from '../src/vm-disk-snapshot.js';

function createFakeVmBundle(vmDir: string, content: {
  disk: string;
  aux: string;
  macosVersion?: string;
}): void {
  fs.mkdirSync(vmDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(vmDir, 0o700);
  fs.writeFileSync(path.join(vmDir, 'disk.img'), content.disk, { mode: 0o600 });
  fs.writeFileSync(path.join(vmDir, 'AuxiliaryStorage.img'), content.aux, { mode: 0o600 });
  fs.writeFileSync(
    path.join(vmDir, 'vm-config.json'),
    JSON.stringify(
      {
        vmId: 'default-macos',
        name: 'Test VM',
        cpuCount: 4,
        memoryBytes: 6 * 1024 ** 3,
        diskSizeBytes: 48 * 1024 ** 3,
        macosVersion: content.macosVersion ?? '26.6.2',
        buildVersion: '25G83',
        installedAt: Date.now(),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

describe('VmDiskSnapshotManager (APFS CoW golden master, pruning, restore & security gates)', () => {
  it('enforces stopped-state & no-state.vzsave hard gates, clones triplet, protects golden masters, and restores repeatedly', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vmsnap-'));
    try {
      const vmDir = path.join(tmpRoot, 'vm-bundle');
      createFakeVmBundle(vmDir, {
        disk: 'GOLDEN-DISK-STATE-v1-' + 'A'.repeat(4096),
        aux: 'GOLDEN-AUX-v1',
        macosVersion: '26.6.2',
      });

      const mgr = new VmDiskSnapshotManager({ maxSnapshots: 5 });

      // 1. Refuse non-stopped states
      await assert.rejects(
        () => mgr.createVmSnapshot(vmDir, { label: 'live', isGolden: true, vmState: 'running' }),
        /运行中|活态|关机/,
      );
      await assert.rejects(
        () => mgr.createVmSnapshot(vmDir, { label: 'paused', vmState: 'paused' }),
        /冻结|paused|关机/,
      );
      await assert.rejects(
        () => mgr.createVmSnapshot(vmDir, { label: 'suspended', vmState: 'suspended' }),
        /挂起|state\.vzsave|关机/,
      );

      // 2. Refuse when leftover state.vzsave exists even if vmState is 'stopped'
      const savePath = path.join(vmDir, 'state.vzsave');
      fs.writeFileSync(savePath, 'SAVED-RAM-DUMP', { mode: 0o600 });
      await assert.rejects(
        () => mgr.createVmSnapshot(vmDir, { label: 'dirty-save', vmState: 'stopped' }),
        /state\.vzsave/,
      );
      fs.unlinkSync(savePath);

      // 3. Create golden master cleanly
      const golden = await mgr.createVmSnapshot(vmDir, {
        label: '干净母盘',
        isGolden: true,
        vmState: 'stopped',
      });
      assert.equal(golden.isGolden, true);
      assert.equal(golden.label, '干净母盘');
      assert.equal(golden.macosVersion, '26.6.2');
      assert.equal(golden.hasAuxiliaryStorage, true);
      assert.ok(golden.diskBytes > 0);
      assert.ok(golden.method === 'apfs_clonefile' || golden.method === 'copy_fallback');

      // Check 0700 snapshots dir & 0600 meta.json permissions
      const snapsStat = fs.lstatSync(path.join(vmDir, 'snapshots'));
      assert.equal(snapsStat.mode & 0o077, 0);
      const metaStat = fs.lstatSync(path.join(vmDir, 'snapshots', golden.snapshotId, 'meta.json'));
      assert.equal(metaStat.mode & 0o077, 0);

      // 4. Create 6 more non-golden snapshots -> pruning keeps N=5 and NEVER deletes golden master
      const nonGoldenIds: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        fs.writeFileSync(path.join(vmDir, 'disk.img'), `DIRTY-STEP-${i}`, { mode: 0o600 });
        const snap = await mgr.createVmSnapshot(vmDir, {
          label: `step-${i}`,
          isGolden: false,
          vmState: 'stopped',
        });
        nonGoldenIds.push(snap.snapshotId);
      }
      const listedAfterPrune = mgr.listVmSnapshots(vmDir);
      assert.equal(listedAfterPrune.length, 5);
      assert.ok(
        listedAfterPrune.some((s) => s.snapshotId === golden.snapshotId && s.isGolden),
        'golden master must never be auto-pruned',
      );
      assert.ok(!listedAfterPrune.some((s) => s.snapshotId === nonGoldenIds[0]));
      assert.ok(!listedAfterPrune.some((s) => s.snapshotId === nonGoldenIds[1]));

      // 5. Mutate live VM and drop stale regular state.vzsave, then restore golden master
      fs.writeFileSync(path.join(vmDir, 'disk.img'), 'AGENT-CORRUPTED-DISK', { mode: 0o600 });
      fs.writeFileSync(path.join(vmDir, 'AuxiliaryStorage.img'), 'CORRUPTED-AUX', { mode: 0o600 });
      fs.writeFileSync(savePath, 'STALE-RAM', { mode: 0o600 });

      await assert.rejects(
        () => mgr.restoreVmSnapshot(vmDir, golden.snapshotId, { vmState: 'running' }),
        /运行中|关机/,
      );

      const restoreRes = await mgr.restoreVmSnapshot(vmDir, golden.snapshotId, {
        vmState: 'stopped',
      });
      assert.equal(restoreRes.restoredSnapshotId, golden.snapshotId);
      assert.ok(restoreRes.undoSnapshotId);
      assert.equal(restoreRes.undoMeta.isGolden, false);
      assert.equal(fs.existsSync(savePath), false, 'stale state.vzsave must be cleaned on restore');

      // Live triplet restored verbatim
      assert.equal(
        fs.readFileSync(path.join(vmDir, 'disk.img'), 'utf8'),
        'GOLDEN-DISK-STATE-v1-' + 'A'.repeat(4096),
      );
      assert.equal(fs.readFileSync(path.join(vmDir, 'AuxiliaryStorage.img'), 'utf8'), 'GOLDEN-AUX-v1');

      // Undo backup preserved pre-restore state
      assert.equal(
        fs.readFileSync(
          path.join(vmDir, 'snapshots', restoreRes.undoSnapshotId, 'disk.img'),
          'utf8',
        ),
        'AGENT-CORRUPTED-DISK',
      );

      // Golden master remains intact for repeatable restores
      fs.writeFileSync(path.join(vmDir, 'disk.img'), 'SECOND-MUTATION', { mode: 0o600 });
      const secondRestore = await mgr.restoreVmSnapshot(vmDir, golden.snapshotId, {
        vmState: 'stopped',
      });
      assert.equal(secondRestore.restoredSnapshotId, golden.snapshotId);
      assert.equal(
        fs.readFileSync(path.join(vmDir, 'disk.img'), 'utf8'),
        'GOLDEN-DISK-STATE-v1-' + 'A'.repeat(4096),
      );

      // Delete works and rejects missing ids cleanly
      assert.equal(mgr.deleteVmSnapshot(vmDir, secondRestore.undoSnapshotId), true);
      assert.equal(mgr.deleteVmSnapshot(vmDir, secondRestore.undoSnapshotId), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports copy_fallback when clone binary is absent and blocks traversal, symlinks, and broad permissions', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vmsnap-sec-'));
    try {
      const vmDir = path.join(tmpRoot, 'vm-bundle');
      createFakeVmBundle(vmDir, {
        disk: 'FALLBACK-DISK',
        aux: 'FALLBACK-AUX',
      });

      const fallbackMgr = new VmDiskSnapshotManager({
        cloneBinaryPath: path.join(tmpRoot, 'non-existent-clone-bin'),
      });

      const snap = await fallbackMgr.createVmSnapshot(vmDir, {
        label: 'fallback-golden',
        isGolden: true,
        vmState: 'stopped',
      });
      assert.equal(snap.method, 'copy_fallback');

      // Reject path traversal snapshotIds
      await assert.rejects(
        () => fallbackMgr.restoreVmSnapshot(vmDir, '../escape', { vmState: 'stopped' }),
        /Invalid VM snapshotId/,
      );
      assert.throws(() => fallbackMgr.deleteVmSnapshot(vmDir, '../../etc'), /Invalid VM snapshotId/);
      assert.throws(() => fallbackMgr.deleteVmSnapshot(vmDir, '.hidden'), /Invalid VM snapshotId/);

      // Reject symlink state.vzsave during restore
      const dummyTarget = path.join(tmpRoot, 'victim.txt');
      fs.writeFileSync(dummyTarget, 'DO-NOT-DELETE');
      const saveSymlink = path.join(vmDir, 'state.vzsave');
      fs.symlinkSync(dummyTarget, saveSymlink);
      await assert.rejects(
        () => fallbackMgr.restoreVmSnapshot(vmDir, snap.snapshotId, { vmState: 'stopped' }),
        /symlink/,
      );
      assert.equal(fs.existsSync(dummyTarget), true, 'symlink target must never be unlinked');
      fs.unlinkSync(saveSymlink);

      // Reject symlink disk.img during create
      const realDisk = path.join(vmDir, 'disk.img');
      const movedDisk = path.join(tmpRoot, 'real-disk.img');
      fs.renameSync(realDisk, movedDisk);
      fs.symlinkSync(movedDisk, realDisk);
      await assert.rejects(
        () => fallbackMgr.createVmSnapshot(vmDir, { vmState: 'stopped' }),
        /symlink/,
      );
      fs.unlinkSync(realDisk);
      fs.renameSync(movedDisk, realDisk);

      // Reject overly broad snapshots directory (0755)
      fs.chmodSync(path.join(vmDir, 'snapshots'), 0o755);
      await assert.rejects(
        () => fallbackMgr.createVmSnapshot(vmDir, { vmState: 'stopped' }),
        /overly broad permissions/,
      );
      fs.chmodSync(path.join(vmDir, 'snapshots'), 0o700);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
