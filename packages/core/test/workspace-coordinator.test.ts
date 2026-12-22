import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { SharedFolderGrant } from '@batonpass/protocol';
import {
  ApfsFolderTimeMachine,
  RestoreError,
  WorkspaceCoordinator,
  type WorkspaceRestoreJournal,
} from '../src/index.js';

function withTempWorkspace(
  fn: (ctx: {
    tmpRoot: string;
    homeDir: string;
    snapsDir: string;
    journalPath: string;
  }) => Promise<void>,
): Promise<void> {
  // Create temp root under process.cwd() so ApfsFolderTimeMachine's `/private` redline is respected cleanly
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-p0-wc-'));
  const homeDir = path.join(tmpRoot, 'home');
  const snapsDir = path.join(tmpRoot, 'snapshots');
  const journalPath = path.join(tmpRoot, 'state', 'restore-journal.json');
  fs.mkdirSync(homeDir, { recursive: true });
  return Promise.resolve()
    .then(() => fn({ tmpRoot, homeDir, snapsDir, journalPath }))
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

function makeGrant(id: string, hostPath: string, mountName: string, overrides?: Partial<SharedFolderGrant>): SharedFolderGrant {
  return {
    id,
    hostPath,
    mountName,
    mode: 'rw',
    enabled: true,
    addedAt: Date.now(),
    ...overrides,
  };
}

describe('P0-3: ApfsFolderTimeMachine consistency, drift detection, .git subtree protection & terminal verification', () => {
  it('detects concurrent live edit drift (RESTORE_DRIFT_CONFLICT) and preserves the new edit without overwriting', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir }) => {
      const dir = path.join(homeDir, 'Projects', 'drift-repo');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'doc.txt'), 'v1-baseline\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'other.txt'), 'other-v1\n', 'utf8');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });
      const grant = makeGrant('g-drift', dir, 'DriftRepo');
      const snap1 = await tm.createSnapshot(grant, 'v1');

      // Agent modifies both files
      fs.writeFileSync(path.join(dir, 'doc.txt'), 'v2-agent-edit\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'other.txt'), 'other-v2\n', 'utf8');

      // Simulate concurrent human save right between restore planning and disk mutation!
      await assert.rejects(
        () =>
          tm.restoreSnapshot(grant, snap1.snapshotId, {
            beforeMutateHook: () => {
              fs.writeFileSync(path.join(dir, 'doc.txt'), 'v3-CONCURRENT-HUMAN-SAVE\n', 'utf8');
            },
          }),
        (err: unknown) => {
          assert.ok(err instanceof RestoreError);
          assert.equal(err.code, 'RESTORE_DRIFT_CONFLICT');
          assert.equal(err.hasMutatedDisk, false);
          return true;
        },
      );

      // Human's concurrent save MUST be preserved untouched, and other.txt also untouched (pre-mutation preflight caught it!)
      assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), 'v3-CONCURRENT-HUMAN-SAVE\n');
      assert.equal(fs.readFileSync(path.join(dir, 'other.txt'), 'utf8'), 'other-v2\n');

      // Once no concurrent drift occurs, restore succeeds and returns terminal verified: true!
      const okRes = await tm.restoreSnapshot(grant, snap1.snapshotId);
      assert.equal(okRes.verified, true);
      assert.deepEqual(okRes.verifiedDiff, { added: [], modified: [], deleted: [], skippedGit: true });
      assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), 'v1-baseline\n');
      assert.equal(fs.readFileSync(path.join(dir, 'other.txt'), 'utf8'), 'other-v1\n');
    });
  });

  it('rejects file↔dir ancestor type conflicts covering nested .git and case-insensitive .GIT subtrees without mutating disk', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir }) => {
      const dir = path.join(homeDir, 'Projects', 'nested-git');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'subrepo'), 'was-a-regular-file\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'README.md'), 'v1\n', 'utf8');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });
      const grant = makeGrant('g-nested', dir, 'NestedGit');
      const snap1 = await tm.createSnapshot(grant, 'v1');

      // Replace file `subrepo` with a directory containing a nested `.git` repo!
      fs.unlinkSync(path.join(dir, 'subrepo'));
      fs.mkdirSync(path.join(dir, 'subrepo', '.git'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'subrepo', '.git', 'HEAD'), 'ref: refs/heads/nested-main\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'subrepo', 'code.ts'), 'export const x = 1;\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'README.md'), 'v2\n', 'utf8');

      await assert.rejects(
        () => tm.restoreSnapshot(grant, snap1.snapshotId),
        (err: unknown) => {
          assert.ok(err instanceof RestoreError);
          assert.equal(err.code, 'PROTECTED_SUBTREE_CONFLICT');
          assert.equal(err.hasMutatedDisk, false);
          return true;
        },
      );

      // Nested .git AND README.md v2 MUST remain completely untouched!
      assert.equal(
        fs.readFileSync(path.join(dir, 'subrepo', '.git', 'HEAD'), 'utf8'),
        'ref: refs/heads/nested-main\n',
      );
      assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), 'v2\n');

      // Also verify uppercase `.GIT` variant is protected (case-insensitive / Unicode semantics)
      fs.rmSync(path.join(dir, 'subrepo', '.git'), { recursive: true, force: true });
      fs.mkdirSync(path.join(dir, 'subrepo', '.GIT'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'subrepo', '.GIT', 'HEAD'), 'ref: refs/heads/upper\n', 'utf8');

      await assert.rejects(
        () => tm.restoreSnapshot(grant, snap1.snapshotId),
        (err: unknown) => {
          assert.ok(err instanceof RestoreError);
          assert.equal(err.code, 'PROTECTED_SUBTREE_CONFLICT');
          return true;
        },
      );
      assert.equal(
        fs.readFileSync(path.join(dir, 'subrepo', '.GIT', 'HEAD'), 'utf8'),
        'ref: refs/heads/upper\n',
      );
    });
  });
});

describe('P0-2: WorkspaceCoordinator unified transactions, 0o600 journal, reverse compensation & recovery_required', () => {
  it('commits multi-folder timeline_rewind atomically with 0o600 journal and rejects all-skipped restores (never false success)', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir, journalPath }) => {
      const dirA = path.join(homeDir, 'Work', 'folderA');
      const dirB = path.join(homeDir, 'Work', 'folderB');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A-v1\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B-v1\n', 'utf8');

      const grants = new Map<string, SharedFolderGrant>([
        ['gA', makeGrant('gA', dirA, 'FolderA')],
        ['gB', makeGrant('gB', dirB, 'FolderB')],
      ]);
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });
      const coord = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
      });

      const cap = await coord.captureMultiFolderSnapshots(['gA', 'gB'], 'cp-v1');
      assert.equal(cap.snapshots.length, 2);
      const snapA = cap.snapshots.find((s) => s.grant.id === 'gA')!.snapshot;
      const snapB = cap.snapshots.find((s) => s.grant.id === 'gB')!.snapshot;

      // Mutate both folders
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A-v2\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B-v2\n', 'utf8');

      // 1. Disable gA and switch gB to RO -> timeline_rewind skips all targets and MUST NOT report success!
      grants.set('gA', { ...grants.get('gA')!, enabled: false });
      grants.set('gB', { ...grants.get('gB')!, mode: 'ro' });

      const skippedRes = await coord.executeRestore({
        kind: 'timeline_rewind',
        checkpointId: 'cp-1',
        targets: [
          { grantId: 'gA', snapshotId: snapA.snapshotId, mountName: 'FolderA' },
          { grantId: 'gB', snapshotId: snapB.snapshotId, mountName: 'FolderB' },
        ],
      });
      assert.equal(skippedRes.ok, false);
      assert.equal(skippedRes.status, 'skipped_only');
      assert.equal(skippedRes.errorCode, 'NO_TARGETS_RESTORED');
      assert.equal(skippedRes.restoredTargets.length, 0);
      assert.equal(skippedRes.skippedTargets.length, 2);
      assert.equal(skippedRes.skippedTargets[0]!.reason, 'grant_disabled');
      assert.equal(skippedRes.skippedTargets[1]!.reason, 'grant_read_only');

      // single_folder on disabled grant fails closed immediately
      const singleDisabled = await coord.executeRestore({
        kind: 'single_folder',
        targets: [{ grantId: 'gA', snapshotId: snapA.snapshotId, mountName: 'FolderA' }],
      });
      assert.equal(singleDisabled.ok, false);
      assert.equal(singleDisabled.errorCode, 'GRANT_DISABLED');

      // 2. Re-enable both RW -> timeline_rewind succeeds, restores both, persists 0o600 journal!
      grants.set('gA', { ...grants.get('gA')!, enabled: true, mode: 'rw' });
      grants.set('gB', { ...grants.get('gB')!, enabled: true, mode: 'rw' });

      const okRes = await coord.executeRestore({
        kind: 'timeline_rewind',
        checkpointId: 'cp-1',
        targets: [
          { grantId: 'gA', snapshotId: snapA.snapshotId, mountName: 'FolderA' },
          { grantId: 'gB', snapshotId: snapB.snapshotId, mountName: 'FolderB' },
        ],
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.status, 'committed');
      assert.equal(okRes.recoveryRequired, false);
      assert.equal(okRes.restoredTargets.length, 2);
      assert.ok(okRes.restoredTargets.every((t) => t.verified === true));
      assert.equal(fs.readFileSync(path.join(dirA, 'a.txt'), 'utf8'), 'A-v1\n');
      assert.equal(fs.readFileSync(path.join(dirB, 'b.txt'), 'utf8'), 'B-v1\n');
      assert.equal(fs.lstatSync(journalPath).mode & 0o777, 0o600);
    });
  });

  it('reverses Folder A via pre-pinned undoSnapshotId when Folder B fails mid-transaction (A succeeds, B fails)', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir, journalPath }) => {
      const dirA = path.join(homeDir, 'Work', 'folderA');
      const dirB = path.join(homeDir, 'Work', 'folderB');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A-v1\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B-v1\n', 'utf8');

      const grants = new Map<string, SharedFolderGrant>([
        ['gA', makeGrant('gA', dirA, 'FolderA')],
        ['gB', makeGrant('gB', dirB, 'FolderB')],
      ]);
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });
      const coord = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
      });

      const snapA = await coord.createSnapshot('gA', 'v1');
      const snapB = await coord.createSnapshot('gB', 'v1');

      // Mutate both to v2
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A-v2-keep-on-rollback\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B-v2\n', 'utf8');

      // Folder A restores cleanly, then Folder B suffers concurrent edit drift!
      const res = await coord.executeRestore({
        kind: 'timeline_rewind',
        checkpointId: 'cp-partial',
        targets: [
          { grantId: 'gA', snapshotId: snapA.snapshotId, mountName: 'FolderA' },
          { grantId: 'gB', snapshotId: snapB.snapshotId, mountName: 'FolderB' },
        ],
        beforeMutateTargetHook: (grantId) => {
          if (grantId === 'gB') {
            fs.writeFileSync(path.join(dirB, 'b.txt'), 'B-v3-CONCURRENT-EDIT\n', 'utf8');
          }
        },
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 'rolled_back');
      assert.equal(res.recoveryRequired, false);
      assert.equal(res.errorCode, 'RESTORE_DRIFT_CONFLICT');
      assert.deepEqual(res.compensatedGrantIds, ['gA']);

      // Folder A MUST be rolled back to its exact pre-transaction v2 contents!
      assert.equal(fs.readFileSync(path.join(dirA, 'a.txt'), 'utf8'), 'A-v2-keep-on-rollback\n');
      // Folder B's concurrent human edit MUST remain preserved!
      assert.equal(fs.readFileSync(path.join(dirB, 'b.txt'), 'utf8'), 'B-v3-CONCURRENT-EDIT\n');

      // Persisted journal records exact compensated/failed statuses
      const persisted = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as WorkspaceRestoreJournal;
      assert.equal(persisted.status, 'rolled_back');
      assert.equal(persisted.targets.find((t) => t.grantId === 'gA')?.status, 'compensated');
      assert.equal(persisted.targets.find((t) => t.grantId === 'gB')?.status, 'failed');
    });
  });

  it('enters persistent recovery_required when reverse compensation fails, refuses writes until explicit acknowledgeRecovery, and survives restart', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir, journalPath }) => {
      const dirA = path.join(homeDir, 'Work', 'folderA');
      const dirB = path.join(homeDir, 'Work', 'folderB');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A-v1\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B-v1\n', 'utf8');

      const grants = new Map<string, SharedFolderGrant>([
        ['gA', makeGrant('gA', dirA, 'FolderA')],
        ['gB', makeGrant('gB', dirB, 'FolderB')],
      ]);
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });

      const recoveryEvents: boolean[] = [];
      const coord = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
        onRecoveryStateChanged: (req) => recoveryEvents.push(req),
        onBeforeCompensateTarget: (grantId) => {
          if (grantId === 'gA') {
            throw new Error('Simulated disk I/O failure during compensation of FolderA');
          }
        },
      });

      const snapA = await coord.createSnapshot('gA', 'v1');
      const snapB = await coord.createSnapshot('gB', 'v1');
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A-v2\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B-v2\n', 'utf8');

      // Trigger failure on B -> compensation of A throws -> persistent recovery_required!
      const failedRes = await coord.executeRestore({
        kind: 'timeline_rewind',
        targets: [
          { grantId: 'gA', snapshotId: snapA.snapshotId },
          { grantId: 'gB', snapshotId: snapB.snapshotId },
        ],
        beforeMutateTargetHook: (grantId) => {
          if (grantId === 'gB') {
            fs.writeFileSync(path.join(dirB, 'b.txt'), 'B-drift\n', 'utf8');
          }
        },
      });

      assert.equal(failedRes.ok, false);
      assert.equal(failedRes.status, 'recovery_required');
      assert.equal(failedRes.recoveryRequired, true);
      assert.equal(failedRes.errorCode, 'RECOVERY_REQUIRED');
      assert.equal(coord.isRecoveryRequired(), true);
      assert.deepEqual(recoveryEvents, [true]);

      // Subsequent restores and snapshots MUST be refused while recovery_required!
      const blockedRestore = await coord.executeRestore({
        kind: 'single_folder',
        targets: [{ grantId: 'gA', snapshotId: snapA.snapshotId }],
      });
      assert.equal(blockedRestore.ok, false);
      assert.equal(blockedRestore.status, 'recovery_required');
      assert.equal(blockedRestore.errorCode, 'RECOVERY_REQUIRED');

      await assert.rejects(() => coord.createSnapshot('gA', 'blocked'), /recovery_required/i);

      // Simulate process restart: new WorkspaceCoordinator loads journal -> MUST STAY recovery_required!
      const restartedEvents: boolean[] = [];
      const coord2 = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
        onRecoveryStateChanged: (req) => restartedEvents.push(req),
      });
      assert.equal(coord2.isRecoveryRequired(), true);
      assert.deepEqual(restartedEvents, [true]);

      // Explicit human acknowledgeRecovery clears the lock cleanly with independent `'recovered'` status!
      const cleared = await coord2.acknowledgeRecovery({
        acknowledgedBy: 'human-operator',
        reason: 'Verified both folders manually',
      });
      assert.equal(coord2.isRecoveryRequired(), false);
      assert.equal(cleared?.status, 'recovered');
      assert.equal(cleared?.recoveryAcknowledgedBy, 'human-operator');
      assert.deepEqual(restartedEvents, [true, false]);

      // After human acknowledgment, restores work normally again
      const resumed = await coord2.executeRestore({
        kind: 'single_folder',
        targets: [{ grantId: 'gB', snapshotId: snapB.snapshotId }],
      });
      assert.equal(resumed.ok, true);
      assert.equal(resumed.status, 'committed');
      assert.equal(fs.readFileSync(path.join(dirB, 'b.txt'), 'utf8'), 'B-v1\n');
    });
  });

  it('detects unfinished crash journal (in_progress) on startup and locks into persistent recovery_required', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir, journalPath }) => {
      const dirA = path.join(homeDir, 'Work', 'folderA');
      fs.mkdirSync(dirA, { recursive: true });

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });

      // Write simulated crash journal left in `in_progress` state
      fs.mkdirSync(path.dirname(journalPath), { recursive: true, mode: 0o700 });
      const crashedJournal: WorkspaceRestoreJournal = {
        version: 1,
        txId: 'rtx_crashed_mid_write',
        kind: 'timeline_rewind',
        checkpointId: 'cp-crash',
        status: 'in_progress',
        startedAt: 1_750_000_000_000,
        updatedAt: 1_750_000_000_500,
        targets: [
          {
            grantId: 'gA',
            mountName: 'FolderA',
            snapshotId: 'snap_1',
            undoSnapshotId: 'snap_undo_1',
            status: 'restored',
            verified: true,
            updatedAt: 1_750_000_000_400,
          },
          {
            grantId: 'gB',
            mountName: 'FolderB',
            snapshotId: 'snap_2',
            undoSnapshotId: 'snap_undo_2',
            status: 'pending',
            updatedAt: 1_750_000_000_400,
          },
        ],
      };
      fs.writeFileSync(journalPath, JSON.stringify(crashedJournal, null, 2), { mode: 0o600 });

      const observedStates: boolean[] = [];
      const coord = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: () => null,
        journalPath,
        onRecoveryStateChanged: (req) => observedStates.push(req),
      });

      assert.equal(coord.isRecoveryRequired(), true);
      assert.deepEqual(observedStates, [true]);
      assert.equal(coord.getLastJournal()?.status, 'recovery_required');
      assert.match(coord.getLastJournal()?.recoveryReason ?? '', /unfinished restore transaction/i);

      // Persisted journal on disk must also have been escalated to `recovery_required`
      const onDisk = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as WorkspaceRestoreJournal;
      assert.equal(onDisk.status, 'recovery_required');
    });
  });

  it('Codex Appendix B: preserves concurrent external edit A3 during reverse compensation and enters persistent recovery_required', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir, journalPath }) => {
      const dirA = path.join(homeDir, 'Work', 'folderA');
      const dirB = path.join(homeDir, 'Work', 'folderB');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A1-baseline\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B1-baseline\n', 'utf8');

      const grants = new Map<string, SharedFolderGrant>([
        ['gA', makeGrant('gA', dirA, 'FolderA')],
        ['gB', makeGrant('gB', dirB, 'FolderB')],
      ]);
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });
      const coord = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
      });

      const snapA1 = await coord.createSnapshot('gA', 'A1');
      const snapB1 = await coord.createSnapshot('gB', 'B1');

      // Advance both folders to A2 / B2
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A2-before-rewind\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B2-before-rewind\n', 'utf8');

      // Rewind [gA -> A1, gB -> B1]:
      // 1. Folder A restores cleanly to A1.
      // 2. Before Folder B mutates, external human edits BOTH Folder A -> A3 AND Folder B -> B3!
      // 3. Folder B fails with RESTORE_DRIFT_CONFLICT (preserving B3).
      // 4. Reverse compensation for Folder A checks expectedCurrentSnapshotId=snapA1, detects A3 !== A1,
      //    refuses to overwrite A3 (COMPENSATION_DRIFT_CONFLICT), and locks persistent recovery_required!
      const res = await coord.executeRestore({
        kind: 'timeline_rewind',
        checkpointId: 'cp-appendix-b',
        targets: [
          { grantId: 'gA', snapshotId: snapA1.snapshotId, mountName: 'FolderA' },
          { grantId: 'gB', snapshotId: snapB1.snapshotId, mountName: 'FolderB' },
        ],
        beforeMutateTargetHook: (grantId) => {
          if (grantId === 'gB') {
            fs.writeFileSync(path.join(dirA, 'a.txt'), 'A3-EXTERNAL-NEW-EDIT-MUST-SURVIVE\n', 'utf8');
            fs.writeFileSync(path.join(dirB, 'b.txt'), 'B3-EXTERNAL-NEW-EDIT-MUST-SURVIVE\n', 'utf8');
          }
        },
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 'recovery_required');
      assert.equal(res.recoveryRequired, true);
      assert.equal(coord.isRecoveryRequired(), true);
      assert.deepEqual(res.compensatedGrantIds, []);

      // BOTH A3 and B3 MUST survive 100% untouched!
      assert.equal(
        fs.readFileSync(path.join(dirA, 'a.txt'), 'utf8'),
        'A3-EXTERNAL-NEW-EDIT-MUST-SURVIVE\n',
      );
      assert.equal(
        fs.readFileSync(path.join(dirB, 'b.txt'), 'utf8'),
        'B3-EXTERNAL-NEW-EDIT-MUST-SURVIVE\n',
      );

      const persisted = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as WorkspaceRestoreJournal;
      assert.equal(persisted.status, 'recovery_required');
      const recA = persisted.targets.find((t) => t.grantId === 'gA');
      assert.equal(recA?.status, 'compensation_failed');
      assert.equal(recA?.errorCode, 'COMPENSATION_DRIFT_CONFLICT');
      tm.dispose();
    });
  });

  it('Codex §7: refuses stale-grant fallback when grant is disabled/RO before compensation, and acknowledgeRecovery persists BEFORE clearing lock', async () => {
    await withTempWorkspace(async ({ tmpRoot, homeDir, snapsDir, journalPath }) => {
      const dirA = path.join(homeDir, 'Work', 'folderA');
      const dirB = path.join(homeDir, 'Work', 'folderB');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A1\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B1\n', 'utf8');

      const grants = new Map<string, SharedFolderGrant>([
        ['gA', makeGrant('gA', dirA, 'FolderA')],
        ['gB', makeGrant('gB', dirB, 'FolderB')],
      ]);
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });
      const coord = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
      });

      const snapA1 = await coord.createSnapshot('gA', 'A1');
      const snapB1 = await coord.createSnapshot('gB', 'B1');
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A2\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B2\n', 'utf8');

      // After Folder A restores to A1, disable grant gA AND inject drift on Folder B!
      // Compensation MUST refuse to fall back to stale target.grant -> enters recovery_required!
      const res = await coord.executeRestore({
        kind: 'timeline_rewind',
        targets: [
          { grantId: 'gA', snapshotId: snapA1.snapshotId, mountName: 'FolderA' },
          { grantId: 'gB', snapshotId: snapB1.snapshotId, mountName: 'FolderB' },
        ],
        beforeMutateTargetHook: (grantId) => {
          if (grantId === 'gB') {
            grants.set('gA', { ...grants.get('gA')!, enabled: false });
            fs.writeFileSync(path.join(dirB, 'b.txt'), 'B3-drift\n', 'utf8');
          }
        },
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'recovery_required');
      assert.equal(res.recoveryRequired, true);
      assert.equal(coord.isRecoveryRequired(), true);
      // Folder A stays at A1 (compensation refused to mutate a disabled grant!)
      assert.equal(fs.readFileSync(path.join(dirA, 'a.txt'), 'utf8'), 'A1\n');

      // Replace journalPath with a symlink so acknowledgeRecovery persistence fails -> memory lock MUST stay true!
      const decoy = path.join(tmpRoot, 'decoy.json');
      fs.writeFileSync(decoy, '{}', { mode: 0o600 });
      fs.unlinkSync(journalPath);
      fs.symlinkSync(decoy, journalPath);

      await assert.rejects(
        () => coord.acknowledgeRecovery({ resolution: 'reconciled', acknowledgedBy: 'human' }),
        /symlink/i,
      );
      assert.equal(
        coord.isRecoveryRequired(),
        true,
        'In-memory recoveryRequired MUST stay locked when journal persistence fails',
      );

      // Remove symlink -> valid acknowledgeRecovery persists resolution and clears lock
      fs.unlinkSync(journalPath);
      const cleared = await coord.acknowledgeRecovery({
        resolution: 'reconciled',
        acknowledgedBy: 'human-reviewer',
        reason: 'Manually merged A1 and B3',
      });
      assert.equal(coord.isRecoveryRequired(), false);
      assert.equal(cleared?.status, 'recovered');
      assert.equal(cleared?.recoveryResolution, 'reconciled');
      assert.equal(cleared?.recoveryAcknowledgedBy, 'human-reviewer');
      const onDisk = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as WorkspaceRestoreJournal;
      assert.equal(onDisk.status, 'recovered');
      assert.equal(onDisk.recoveryResolution, 'reconciled');
      tm.dispose();
    });
  });

  it('Stage 5B P0-1: NEVER overwrites concurrent external save A3 during terminal verification (single & multi-folder), keeps undoSnapshot, locks recovery_required across restart, and transitions to recovered on ack', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir, journalPath }) => {
      const dirA = path.join(homeDir, 'Work', 'folderA');
      const dirB = path.join(homeDir, 'Work', 'folderB');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A1-baseline\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B1-baseline\n', 'utf8');

      const grants = new Map<string, SharedFolderGrant>([
        ['gA', makeGrant('gA', dirA, 'FolderA')],
        ['gB', makeGrant('gB', dirB, 'FolderB')],
      ]);
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });
      const coord = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
      });

      const snapA1 = await coord.createSnapshot('gA', 'A1');
      const snapB1 = await coord.createSnapshot('gB', 'B1');

      // Advance both folders to A2 / B2
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A2-pre-rewind\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B2-pre-rewind\n', 'utf8');

      // Case 1 (Multi-folder): Folder A restores cleanly to A1; Folder B mutates disk to B1, then
      // external writer saves B3 right before terminal strict_hash verification -> RESTORE_VERIFY_FAILED (hasMutatedDisk: true)!
      const multiRes = await coord.executeRestore({
        kind: 'timeline_rewind',
        checkpointId: 'cp-p0-1',
        targets: [
          { grantId: 'gA', snapshotId: snapA1.snapshotId, mountName: 'FolderA' },
          { grantId: 'gB', snapshotId: snapB1.snapshotId, mountName: 'FolderB' },
        ],
        afterMutateTargetBeforeVerifyHook: (grantId) => {
          if (grantId === 'gB') {
            fs.writeFileSync(path.join(dirB, 'b.txt'), 'B3-EXTERNAL-SAVE-DURING-VERIFY\n', 'utf8');
          }
        },
      });

      assert.equal(multiRes.ok, false);
      assert.equal(multiRes.status, 'recovery_required');
      assert.equal(multiRes.recoveryRequired, true);
      assert.equal(coord.isRecoveryRequired(), true);
      // Previously restored Folder A was safely compensated back to A2 via expectedCurrentSnapshotId=snapA1
      assert.deepEqual(multiRes.compensatedGrantIds, ['gA']);
      assert.equal(fs.readFileSync(path.join(dirA, 'a.txt'), 'utf8'), 'A2-pre-rewind\n');
      // Failing mutated Folder B MUST preserve B3 untouched (NEVER rolled back over B3 to B2!)
      assert.equal(
        fs.readFileSync(path.join(dirB, 'b.txt'), 'utf8'),
        'B3-EXTERNAL-SAVE-DURING-VERIFY\n',
      );

      const recB = multiRes.journal.targets.find((t) => t.grantId === 'gB');
      assert.equal(recB?.status, 'compensation_failed');
      assert.equal(recB?.errorCode, 'RESTORE_VERIFY_FAILED');
      assert.match(recB?.errorMessage ?? '', /concurrent external writes|preserved/i);
      assert.ok(recB?.undoSnapshotId, 'Pre-pinned undoSnapshot (B2) must be preserved in journal');
      // Verify undoSnapshot B2 is still intact in TimeMachine
      const bSnaps = tm.listSnapshots('gB');
      assert.ok(bSnaps.some((s) => s.snapshotId === recB!.undoSnapshotId));

      // Simulated restart MUST remain locked in recovery_required
      const restarted = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
      });
      assert.equal(restarted.isRecoveryRequired(), true);

      // Acknowledge recovery -> persists independent `'recovered'` status (distinct from `'rolled_back'`)
      const acked = await restarted.acknowledgeRecovery({
        resolution: 'reviewed',
        acknowledgedBy: 'human-auditor',
        reason: 'Kept B3 and inspected B2 undo snapshot',
      });
      assert.equal(restarted.isRecoveryRequired(), false);
      assert.equal(acked?.status, 'recovered');
      assert.equal(acked?.recoveryResolution, 'reviewed');

      // Case 2 (Single-folder): Folder A mutates disk to A1, then external save writes A3 before terminal verify!
      const singleRes = await restarted.executeRestore({
        kind: 'single_folder',
        targets: [{ grantId: 'gA', snapshotId: snapA1.snapshotId, mountName: 'FolderA' }],
        afterMutateTargetBeforeVerifyHook: () => {
          fs.writeFileSync(path.join(dirA, 'a.txt'), 'A3-SINGLE-FOLDER-EXTERNAL-SAVE\n', 'utf8');
        },
      });
      assert.equal(singleRes.ok, false);
      assert.equal(singleRes.status, 'recovery_required');
      assert.equal(singleRes.recoveryRequired, true);
      assert.deepEqual(singleRes.compensatedGrantIds, []);
      assert.equal(
        fs.readFileSync(path.join(dirA, 'a.txt'), 'utf8'),
        'A3-SINGLE-FOLDER-EXTERNAL-SAVE\n',
      );
      const recA = singleRes.journal.targets.find((t) => t.grantId === 'gA');
      assert.equal(recA?.status, 'compensation_failed');
      assert.ok(recA?.undoSnapshotId);

      tm.dispose();
    });
  });

  it('Stage 6B (Codex P0-1): ineligiblePolicy fail_all aborts multi-folder rewind before touching disk, and markExternalRecoveryRequired persists recovery_required across restart', async () => {
    await withTempWorkspace(async ({ homeDir, snapsDir, journalPath }) => {
      const dirA = path.join(homeDir, 'Work', 'folderA');
      const dirB = path.join(homeDir, 'Work', 'folderB');
      const dirC = path.join(homeDir, 'Work', 'folderC');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.mkdirSync(dirC, { recursive: true });
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A1\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B1\n', 'utf8');
      fs.writeFileSync(path.join(dirC, 'c.txt'), 'C1\n', 'utf8');

      const grants = new Map<string, SharedFolderGrant>([
        ['gA', makeGrant('gA', dirA, 'FolderA')],
        ['gB', makeGrant('gB', dirB, 'FolderB')],
        ['gC', makeGrant('gC', dirC, 'FolderC')],
      ]);
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-copy',
        homeDir,
      });
      const recoveryEvents: Array<{ locked: boolean; reason?: string }> = [];
      const coord = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
        onRecoveryStateChanged: (locked, journal) => {
          recoveryEvents.push({ locked, reason: journal?.recoveryReason });
        },
      });

      const snapA1 = await coord.createSnapshot('gA', 'A1');
      const snapB1 = await coord.createSnapshot('gB', 'B1');
      const snapC1 = await coord.createSnapshot('gC', 'C1');

      // Mutate all folders to v2, then toggle FolderB -> RO and FolderC -> disabled
      fs.writeFileSync(path.join(dirA, 'a.txt'), 'A2-must-stay-untouched\n', 'utf8');
      fs.writeFileSync(path.join(dirB, 'b.txt'), 'B2\n', 'utf8');
      fs.writeFileSync(path.join(dirC, 'c.txt'), 'C2\n', 'utf8');
      grants.set('gB', makeGrant('gB', dirB, 'FolderB', { mode: 'ro' }));
      grants.set('gC', makeGrant('gC', dirC, 'FolderC', { enabled: false }));

      // 1. Multi-folder rewind with ineligiblePolicy: 'fail_all' -> MUST abort in preflight, list BOTH B and C in skippedTargets, and NEVER mutate FolderA!
      const failAllRes = await coord.executeRestore({
        kind: 'timeline_rewind',
        checkpointId: 'cp-fail-all',
        ineligiblePolicy: 'fail_all',
        targets: [
          { grantId: 'gA', snapshotId: snapA1.snapshotId, mountName: 'FolderA' },
          { grantId: 'gB', snapshotId: snapB1.snapshotId, mountName: 'FolderB' },
          { grantId: 'gC', snapshotId: snapC1.snapshotId, mountName: 'FolderC' },
        ],
      });
      assert.equal(failAllRes.ok, false);
      assert.equal(failAllRes.status, 'rolled_back');
      assert.equal(failAllRes.recoveryRequired, false);
      assert.deepEqual(failAllRes.restoredTargets, []);
      assert.equal(failAllRes.skippedTargets.length, 2);
      assert.deepEqual(
        failAllRes.skippedTargets.map((s) => ({ grantId: s.grantId, reason: s.reason })),
        [
          { grantId: 'gB', reason: 'grant_read_only' },
          { grantId: 'gC', reason: 'grant_disabled' },
        ],
      );
      assert.equal(
        fs.readFileSync(path.join(dirA, 'a.txt'), 'utf8'),
        'A2-must-stay-untouched\n',
        'fail_all MUST NOT mutate FolderA when FolderB/C are ineligible',
      );

      // 2. Host-controlled markExternalRecoveryRequired persists 0o600 recovery_required, notifies listener, blocks writes, and survives restart!
      const locked = await coord.markExternalRecoveryRequired(
        'Guest VirtioFS refresh failed after switchBranch disk restore',
        {
          kind: 'timeline_rewind',
          checkpointId: 'cp-ext-lock',
          errorCode: 'GUEST_REFRESH_FAILED',
          errorMessage: 'guest remount timed out',
        },
      );
      assert.equal(locked.status, 'recovery_required');
      assert.equal(locked.checkpointId, 'cp-ext-lock');
      assert.equal(locked.errorCode, 'GUEST_REFRESH_FAILED');
      assert.equal(coord.isRecoveryRequired(), true);
      assert.equal(fs.lstatSync(journalPath).mode & 0o777, 0o600);
      assert.ok(recoveryEvents.some((e) => e.locked === true && e.reason?.includes('Guest VirtioFS refresh failed')));

      // Subsequent snapshot & restore calls are blocked while locked
      await assert.rejects(() => coord.createSnapshot('gA', 'blocked'), /recovery_required/i);
      const blockedRestore = await coord.executeRestore({
        kind: 'single_folder',
        targets: [{ grantId: 'gA', snapshotId: snapA1.snapshotId, mountName: 'FolderA' }],
      });
      assert.equal(blockedRestore.ok, false);
      assert.equal(blockedRestore.status, 'recovery_required');

      // Survives restart -> explicit acknowledgeRecovery clears lock cleanly
      const restarted = new WorkspaceCoordinator({
        timeMachine: tm,
        resolveGrant: (id) => grants.get(id),
        journalPath,
      });
      assert.equal(restarted.isRecoveryRequired(), true);
      assert.equal(restarted.getLastJournal()?.errorCode, 'GUEST_REFRESH_FAILED');

      const recovered = await restarted.acknowledgeRecovery({
        resolution: 'reconciled',
        acknowledgedBy: 'human-operator',
        reason: 'Verified Guest mount and reconciled files',
      });
      assert.equal(restarted.isRecoveryRequired(), false);
      assert.equal(recovered?.status, 'recovered');
      assert.equal(recovered?.recoveryResolution, 'reconciled');

      tm.dispose();
    });
  });
});
