import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VmHostProfile } from '@batonpass/protocol';
import {
  ApfsFolderTimeMachine,
  FolderGrantStore,
  RESERVED_SYSTEM_MOUNT_NAMES,
  computeVmAutoPlan,
  ensurePrivateUserDir,
  isReservedSystemMountName,
  sanitizeMountName,
  validateHostFolderForGrant,
} from '../src/index.js';

const GIB = 1024 ** 3;

describe('folder-sandbox (sensitive redlines, symlink escape blocking, 0600 store)', () => {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vmfld-')));
  const fakeHome = path.join(rootDir, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });

  after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('sanitizes mount names cleanly and deduplicates case-insensitively', () => {
    assert.equal(sanitizeMountName('my-project'), 'my-project');
    assert.equal(sanitizeMountName('..hidden/bad:name'), 'hidden_bad_name');
    assert.equal(sanitizeMountName('..'), 'shared');
    assert.equal(sanitizeMountName('MyProject', ['myproject']), 'MyProject-2');
    assert.equal(sanitizeMountName('MyProject', ['myproject', 'myproject-2']), 'MyProject-3');
  });

  it('allows safe project subdirs and hard-blocks system roots, $HOME, sensitive trees, ancestors, and symlink escapes', () => {
    const safeProject = path.join(fakeHome, 'Projects', 'demo-app');
    fs.mkdirSync(safeProject, { recursive: true });

    const okRes = validateHostFolderForGrant(safeProject, { homeDir: fakeHome });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.canonicalPath, safeProject);
      assert.equal(okRes.suggestedMountName, 'demo-app');
    }

    // System roots & /Volumes itself
    for (const sysPath of ['/', '/System', '/Library', '/Applications', '/private', '/etc', '/var', '/usr', '/bin', '/sbin', '/Volumes']) {
      if (!fs.existsSync(sysPath)) continue;
      const r = validateHostFolderForGrant(sysPath, { homeDir: fakeHome });
      assert.equal(r.ok, false, `Expected system path "${sysPath}" to be blocked`);
    }

    // $HOME root itself
    assert.equal(validateHostFolderForGrant(fakeHome, { homeDir: fakeHome }).ok, false);
    assert.equal(validateHostFolderForGrant('~', { homeDir: fakeHome }).ok, false);

    // All sensitive home subtrees + descendants + ancestors containing them
    const sensitiveRelPaths = [
      '.ssh',
      '.ssh/keys',
      '.gnupg',
      '.aws',
      '.kube',
      '.docker',
      '.config',                       // ancestor of .config/gcloud
      '.config/gcloud',
      '.batonpass',
      'Library',                       // ancestor of Library/Keychains
      'Library/Keychains',
      'Library/Safari',
      'Library/Messages',
      'Library/Mail',
      'Library/Cookies',
      'Library/Application Support',   // ancestor of Chrome/Arc/BatonPass
      'Library/Application Support/Google',
      'Library/Application Support/Google/Chrome',
      'Library/Application Support/Arc',
      'Library/Application Support/BatonPass',
    ];
    for (const rel of sensitiveRelPaths) {
      const p = path.join(fakeHome, rel);
      fs.mkdirSync(p, { recursive: true });
      const r = validateHostFolderForGrant(p, { homeDir: fakeHome });
      assert.equal(r.ok, false, `Expected sensitive/ancestor path "~/${rel}" to be blocked`);
    }

    // Symlink escape to ~/.ssh and /etc
    const symlinkToSsh = path.join(fakeHome, 'Projects', 'totally-innocent');
    fs.symlinkSync(path.join(fakeHome, '.ssh'), symlinkToSsh);
    assert.equal(validateHostFolderForGrant(symlinkToSsh, { homeDir: fakeHome }).ok, false);

    const symlinkToEtc = path.join(fakeHome, 'Projects', 'etc-link');
    fs.symlinkSync('/etc', symlinkToEtc);
    assert.equal(validateHostFolderForGrant(symlinkToEtc, { homeDir: fakeHome }).ok, false);

    // Dangling symlink, regular file, relative path
    const dangling = path.join(fakeHome, 'Projects', 'dangling');
    fs.symlinkSync(path.join(fakeHome, 'does-not-exist'), dangling);
    assert.equal(validateHostFolderForGrant(dangling, { homeDir: fakeHome }).ok, false);

    const regularFile = path.join(fakeHome, 'Projects', 'file.txt');
    fs.writeFileSync(regularFile, 'hi');
    assert.equal(validateHostFolderForGrant(regularFile, { homeDir: fakeHome }).ok, false);
    assert.equal(validateHostFolderForGrant('./relative-dir', { homeDir: fakeHome }).ok, false);
  });

  it('persists FolderGrantStore with 0600 mode, rejects broad/symlink store files, and blocks post-grant symlink swaps', () => {
    const stateDir = ensurePrivateUserDir(path.join(rootDir, 'store-state'));
    const storePath = path.join(stateDir, 'vm-folders.json');
    const dirA = path.join(fakeHome, 'Work', 'alpha');
    const dirB = path.join(fakeHome, 'Work', 'beta');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const store = new FolderGrantStore({ storePath, homeDir: fakeHome });
    const gA = store.add(dirA, 'ro');
    const gB = store.add(dirB, 'rw');
    assert.equal(fs.lstatSync(storePath).mode & 0o777, 0o600);
    assert.equal(store.list().length, 2);

    assert.deepEqual(store.toActiveVmShares(), [
      { mountName: 'alpha', hostPath: dirA, readOnly: true },
      { mountName: 'beta', hostPath: dirB, readOnly: false },
    ]);

    store.setMode(gA.id, 'rw');
    store.setEnabled(gB.id, false);
    store.recordSnapshot(gA.id, 'snap_1', 12345);

    // Reload from disk verifies persistence
    const reloaded = new FolderGrantStore({ storePath, homeDir: fakeHome });
    const loadedA = reloaded.get(gA.id);
    assert.equal(loadedA?.mode, 'rw');
    assert.equal(loadedA?.lastSnapshotId, 'snap_1');
    assert.equal(reloaded.toActiveVmShares().length, 1);

    // Post-grant symlink swap on dirA -> toActiveVmShares MUST silently exclude it!
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.symlinkSync(path.join(fakeHome, '.ssh'), dirA);
    assert.deepEqual(reloaded.toActiveVmShares(), []);

    // Restore dirA and test 0644 / symlink store file rejection
    fs.unlinkSync(dirA);
    fs.mkdirSync(dirA, { recursive: true });

    fs.chmodSync(storePath, 0o644);
    assert.throws(() => new FolderGrantStore({ storePath, homeDir: fakeHome }), /overly broad permissions/i);
    fs.chmodSync(storePath, 0o600);

    const symStorePath = path.join(stateDir, 'sym-folders.json');
    fs.symlinkSync(storePath, symStorePath);
    assert.throws(() => new FolderGrantStore({ storePath: symStorePath, homeDir: fakeHome }), /symlink/i);
    fs.unlinkSync(symStorePath);

    assert.equal(reloaded.remove(gB.id), true);
    assert.equal(reloaded.list().length, 1);
  });

  it('M0-5: blocks reserved system mount names (BatonPass Inbox / BatonPass Tools) in add/addGrant/updateGrant/setEnabled and excludes legacy collisions from toActiveVmShares', () => {
    assert.deepEqual([...RESERVED_SYSTEM_MOUNT_NAMES], ['BatonPass Inbox', 'BatonPass Tools']);

    // Case-insensitive & post-sanitization detection
    for (const reserved of [
      'BatonPass Inbox',
      'batonpass inbox',
      '  BATONPASS   INBOX  ',
      '..BatonPass Inbox',
      'BatonPass Tools',
      'batonpass tools',
      '  BatonPass   Tools ',
    ]) {
      assert.equal(isReservedSystemMountName(reserved), true, `Expected "${reserved}" to be reserved`);
    }
    for (const safe of ['alpha', 'My BatonPass Inbox Notes', 'BatonPass Inbox 2', 'Tools', '']) {
      assert.equal(isReservedSystemMountName(safe), false, `Expected "${safe}" to be allowed`);
    }

    const stateDir = ensurePrivateUserDir(path.join(rootDir, 'm05-state'));
    const storePath = path.join(stateDir, 'vm-folders.json');
    const inboxDir = path.join(fakeHome, 'Work', 'BatonPass Inbox');
    const toolsDir = path.join(fakeHome, 'Work', 'BatonPass Tools');
    const normalDir = path.join(fakeHome, 'Work', 'normal-work');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.mkdirSync(toolsDir, { recursive: true });
    fs.mkdirSync(normalDir, { recursive: true });

    const store = new FolderGrantStore({ storePath, homeDir: fakeHome });

    // 1. Adding a folder literally named "BatonPass Inbox" or "BatonPass Tools" MUST be rejected with rename guidance
    assert.throws(
      () => store.addGrant(inboxDir, 'ro'),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === 'RESERVED_MOUNT_NAME' &&
        /保留名称|改名/.test(err.message),
    );
    assert.throws(
      () => store.add(toolsDir, 'rw'),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === 'RESERVED_MOUNT_NAME',
    );
    // Explicit colliding mountName on a normal folder MUST also be rejected
    assert.throws(
      () => store.addGrant(normalDir, 'rw', { mountName: 'batonpass   inbox' }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === 'RESERVED_MOUNT_NAME',
    );
    assert.equal(store.list().length, 0);

    // 2. Providing a safe explicit mountName allows sharing without colliding with system Inbox
    const renamedInbox = store.addGrant(inboxDir, 'ro', { mountName: 'UserInboxBackup' });
    assert.equal(renamedInbox.mountName, 'UserInboxBackup');

    const gNormal = store.addGrant(normalDir, 'rw');
    assert.equal(gNormal.mountName, 'normal-work');

    // 3. updateGrant MUST reject renaming to a reserved system name while preserving existing mountName
    assert.throws(
      () => store.updateGrant(gNormal.id, { mountName: 'BatonPass Inbox' }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === 'RESERVED_MOUNT_NAME',
    );
    assert.throws(
      () => store.updateGrant(gNormal.id, { mountName: '  batonpass tools ' }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === 'RESERVED_MOUNT_NAME',
    );
    assert.equal(store.get(gNormal.id)?.mountName, 'normal-work');

    // Safe updateGrant rename succeeds & persists
    const updatedNormal = store.updateGrant(gNormal.id, { mountName: 'Project Alpha', mode: 'ro' });
    assert.equal(updatedNormal.mountName, 'Project Alpha');
    assert.equal(updatedNormal.mode, 'ro');

    // 4. Legacy pre-M0-5 vm-folders.json containing a user grant named "BatonPass Inbox" is excluded from toActiveVmShares & blocked from setEnabled(true)
    const legacyStorePath = path.join(stateDir, 'legacy-vm-folders.json');
    fs.writeFileSync(
      legacyStorePath,
      JSON.stringify(
        {
          version: 1,
          grants: [
            {
              id: 'fld_legacy_collision',
              hostPath: inboxDir,
              mountName: 'BatonPass Inbox',
              mode: 'ro',
              enabled: true,
              addedAt: Date.now(),
              lastSnapshotId: null,
              lastSnapshotAt: null,
            },
            {
              id: 'fld_legacy_safe',
              hostPath: normalDir,
              mountName: 'normal-work',
              mode: 'rw',
              enabled: true,
              addedAt: Date.now(),
              lastSnapshotId: null,
              lastSnapshotAt: null,
            },
          ],
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    const legacyStore = new FolderGrantStore({ storePath: legacyStorePath, homeDir: fakeHome });
    const activeShares = legacyStore.toActiveVmShares();
    assert.deepEqual(
      activeShares.map((s) => s.mountName),
      ['normal-work'],
      'Legacy colliding "BatonPass Inbox" grant MUST NOT enter active VM shares',
    );
    assert.throws(
      () => legacyStore.setEnabled('fld_legacy_collision', true),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === 'RESERVED_MOUNT_NAME',
    );
  });
});

describe('computeVmAutoPlan (multi-hardware adaptive Apple Silicon planner)', () => {
  const baseProfile: VmHostProfile = {
    arch: 'arm64',
    osVersion: '15.2',
    cpuCores: 10,
    memoryBytes: 16 * GIB,
    freeDiskBytes: 120 * GIB,
    virtualizationSupported: true,
    swiftAvailable: true,
    volumes: [
      { name: 'Macintosh HD', path: '/', freeBytes: 120 * GIB, isExternal: false, isApfs: true },
    ],
  };

  it('scales CPU, memory, and sparse disk across 8 / 16 / 24 / 32 / 64 GB Macs', () => {
    const p8 = computeVmAutoPlan({ ...baseProfile, cpuCores: 8, memoryBytes: 8 * GIB });
    assert.equal(p8.cpuCount, 4);
    assert.equal(p8.memoryBytes, 4 * GIB);
    assert.equal(p8.recommended, true);
    assert.ok(p8.warnings.some((w) => /4 GB/.test(w)));

    const p16 = computeVmAutoPlan(baseProfile);
    assert.equal(p16.cpuCount, 4);
    assert.equal(p16.memoryBytes, 6 * GIB);
    assert.equal(p16.diskSizeBytes, 64 * GIB);
    assert.equal(p16.recommended, true);
    assert.equal(p16.warnings.length, 0);

    const p24 = computeVmAutoPlan({ ...baseProfile, cpuCores: 10, memoryBytes: 24 * GIB });
    assert.equal(p24.memoryBytes, 8 * GIB);

    const p32 = computeVmAutoPlan({ ...baseProfile, cpuCores: 14, memoryBytes: 32 * GIB });
    assert.equal(p32.cpuCount, 6);
    assert.equal(p32.memoryBytes, 10 * GIB);

    const p64 = computeVmAutoPlan({ ...baseProfile, cpuCores: 16, memoryBytes: 64 * GIB });
    assert.equal(p64.cpuCount, 6);
    assert.equal(p64.memoryBytes, 16 * GIB);
  });

  it('warns when internal disk < 45 GB, highlights external APFS SSD, and auto-routes when internal < 28 GB', () => {
    const tightProfile: VmHostProfile = {
      ...baseProfile,
      freeDiskBytes: 40 * GIB,
      volumes: [
        { name: 'Macintosh HD', path: '/', freeBytes: 40 * GIB, isExternal: false, isApfs: true },
        { name: 'WorkSSD', path: '/Volumes/WorkSSD', freeBytes: 400 * GIB, isExternal: true, isApfs: true },
      ],
    };
    const tightPlan = computeVmAutoPlan(tightProfile);
    assert.equal(tightPlan.diskSizeBytes, 48 * GIB);
    assert.equal(tightPlan.recommended, true);
    assert.ok(tightPlan.warnings.some((w) => w.includes('WorkSSD') && w.includes('45 GB')));

    const criticalProfile: VmHostProfile = {
      ...baseProfile,
      freeDiskBytes: 18 * GIB,
      volumes: [
        { name: 'Macintosh HD', path: '/', freeBytes: 18 * GIB, isExternal: false, isApfs: true },
        { name: 'WorkSSD', path: '/Volumes/WorkSSD', freeBytes: 400 * GIB, isExternal: true, isApfs: true },
      ],
    };
    const rerouted = computeVmAutoPlan(criticalProfile);
    assert.equal(rerouted.storageDir, '/Volumes/WorkSSD/BatonPass/vms');
    assert.equal(rerouted.diskSizeBytes, 64 * GIB);
    assert.equal(rerouted.recommended, true);

    // Non-APFS external volume selected explicitly -> warning
    const exfatPlan = computeVmAutoPlan(
      {
        ...baseProfile,
        volumes: [
          ...baseProfile.volumes,
          { name: 'USBDrive', path: '/Volumes/USBDrive', freeBytes: 200 * GIB, isExternal: true, isApfs: false },
        ],
      },
      { preferredStorageDir: '/Volumes/USBDrive/vms' },
    );
    assert.ok(exfatPlan.warnings.some((w) => /APFS/.test(w)));
  });

  it('marks plan not recommended on x64, unsupported virtualization, macOS 12, or < 28 GB with no external drive', () => {
    assert.equal(computeVmAutoPlan({ ...baseProfile, arch: 'x64' }).recommended, false);
    assert.equal(computeVmAutoPlan({ ...baseProfile, virtualizationSupported: false }).recommended, false);
    assert.equal(computeVmAutoPlan({ ...baseProfile, osVersion: '12.6' }).recommended, false);
    assert.equal(
      computeVmAutoPlan({
        ...baseProfile,
        freeDiskBytes: 20 * GIB,
        volumes: [{ name: 'Macintosh HD', path: '/', freeBytes: 20 * GIB, isExternal: false, isApfs: true }],
      }).recommended,
      false,
    );
  });
});

describe('ApfsFolderTimeMachine (snapshot, N=5 prune, diff, restore, .git protection, symlink safety)', () => {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-tm-')));
  const fakeHome = path.join(rootDir, 'home');
  const snapshotsDir = path.join(rootDir, 'snapshots');
  const projectDir = path.join(fakeHome, 'Projects', 'repo');
  const outsideSecretDir = path.join(fakeHome, '.ssh');

  fs.mkdirSync(path.join(projectDir, '.git', 'objects'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  fs.mkdirSync(outsideSecretDir, { recursive: true });
  fs.writeFileSync(path.join(outsideSecretDir, 'id_ed25519'), 'PRIVATE_SSH_KEY_DO_NOT_TOUCH');
  fs.writeFileSync(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(projectDir, 'README.md'), 'v1 readme\n');
  fs.writeFileSync(path.join(projectDir, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.symlinkSync('../.ssh/id_ed25519', path.join(projectDir, 'link-to-ssh'));

  after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('snapshots without following symlinks, diffs & restores cleanly while preserving .git/ and protecting target snapshot from pruning', async () => {
    const store = new FolderGrantStore({
      storePath: path.join(rootDir, 'vm-folders.json'),
      homeDir: fakeHome,
    });
    const grant = store.add(projectDir, 'rw');

    // Point to nonexistent clone binary so copy_fallback is exercised deterministically inside sandbox
    const tm = new ApfsFolderTimeMachine({
      snapshotsDir,
      cloneBinaryPath: path.join(rootDir, 'no-clone-bin'),
      maxSnapshotsPerGrant: 5,
      homeDir: fakeHome,
    });

    const snap1 = await tm.createSnapshot(grant, 'baseline');
    assert.equal(snap1.method, 'copy_fallback');
    // Symlink inside snapshot MUST remain a symlink (never dereferenced into copying SSH key!)
    assert.equal(fs.lstatSync(path.join(snap1.snapshotPath, 'link-to-ssh')).isSymbolicLink(), true);

    // Create 4 more snapshots (total 5) then verify N=5 pruning when creating a 6th
    await new Promise((r) => setTimeout(r, 5));
    await tm.createSnapshot(grant, 's2');
    await new Promise((r) => setTimeout(r, 5));
    await tm.createSnapshot(grant, 's3');
    await new Promise((r) => setTimeout(r, 5));
    await tm.createSnapshot(grant, 's4');
    await new Promise((r) => setTimeout(r, 5));
    await tm.createSnapshot(grant, 's5');
    assert.equal(tm.listSnapshots(grant.id).length, 5);

    // Mutate projectDir (modify, delete, add, add empty dir, mutate .git, AND attempt symlink-dir pivot!)
    fs.writeFileSync(path.join(projectDir, 'README.md'), 'CORRUPTED BY AGENT\n');
    fs.unlinkSync(path.join(projectDir, 'src', 'app.ts'));
    fs.rmSync(path.join(projectDir, 'src'), { recursive: true, force: true });
    // Attacker VM replaces `src` with symlink pointing to ~/.ssh!
    fs.symlinkSync(outsideSecretDir, path.join(projectDir, 'src'));
    fs.mkdirSync(path.join(projectDir, 'extra-dir'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'extra-dir', 'junk.txt'), 'junk');
    // Advance .git state (must NEVER be reverted or wiped!)
    fs.writeFileSync(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/feature-after-snap\n');
    fs.writeFileSync(path.join(projectDir, '.git', 'objects', 'new-obj'), 'git-object-data');

    // Preview diff skips .git
    const preview = tm.previewDiff(projectDir, snap1.snapshotPath);
    assert.equal(preview.skippedGit, true);
    assert.deepEqual(preview.modified, ['README.md']);
    assert.deepEqual(preview.deleted, ['src/app.ts']);
    assert.deepEqual(preview.added, ['extra-dir/junk.txt', 'src']);

    // Restore snap1 (which is the oldest of 5 — must be protected from pre-restore undo pruning!)
    const restored = await tm.restoreSnapshot(grant, snap1.snapshotId);
    assert.equal(restored.restoredFrom.snapshotId, snap1.snapshotId);
    assert.ok(restored.undoSnapshot.snapshotId);

    // Verify files restored cleanly
    assert.equal(fs.readFileSync(path.join(projectDir, 'README.md'), 'utf8'), 'v1 readme\n');
    assert.equal(fs.lstatSync(path.join(projectDir, 'src')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(projectDir, 'src', 'app.ts'), 'utf8'), 'export const v = 1;\n');
    assert.equal(fs.existsSync(path.join(projectDir, 'extra-dir')), false);

    // Verify ~/.ssh was 100% untouched despite the symlink-dir pivot attempt!
    assert.equal(
      fs.readFileSync(path.join(outsideSecretDir, 'id_ed25519'), 'utf8'),
      'PRIVATE_SSH_KEY_DO_NOT_TOUCH',
    );
    assert.equal(fs.existsSync(path.join(outsideSecretDir, 'app.ts')), false);

    // Verify .git/ was 100% preserved!
    assert.equal(
      fs.readFileSync(path.join(projectDir, '.git', 'HEAD'), 'utf8'),
      'ref: refs/heads/feature-after-snap\n',
    );
    assert.equal(
      fs.readFileSync(path.join(projectDir, '.git', 'objects', 'new-obj'), 'utf8'),
      'git-object-data',
    );
  });
});
