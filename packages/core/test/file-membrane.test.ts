import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureMembraneInboxDir,
  ingestHostPathsIntoMembraneInbox,
  MEMBRANE_INBOX_GUEST_ROOT,
  MEMBRANE_INBOX_MOUNT_NAME,
  resolveMembraneInboxDir,
  sanitizeMembraneFileName,
} from '../src/file-membrane.js';
import { validateHostFolderForGrant } from '../src/folder-sandbox.js';

function withTempSandbox(fn: (ctx: { root: string; homeDir: string; inboxDir: string }) => Promise<void> | void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-membrane-test-'));
  const homeDir = path.join(root, 'home');
  const inboxDir = path.join(root, 'vm-inbox');
  fs.mkdirSync(homeDir, { recursive: true });
  return Promise.resolve()
    .then(() => fn({ root, homeDir, inboxDir }))
    .finally(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });
}

test('ingestHostPathsIntoMembraneInbox: clones/copies safe files & dirs read-only, disambiguates names, scrubs nested secrets, and omits hostPath', async () => {
  await withTempSandbox(async ({ homeDir, inboxDir }) => {
    const workDir = path.join(homeDir, 'Documents', 'work');
    fs.mkdirSync(workDir, { recursive: true });

    const docPath = path.join(workDir, 'Q3 Report.txt');
    fs.writeFileSync(docPath, 'Revenue: $42,000\n', 'utf8');

    // Directory containing a normal file, a nested .env secret, and a symlink escape
    const folderPath = path.join(workDir, 'project-pack');
    fs.mkdirSync(path.join(folderPath, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(folderPath, 'sub', 'notes.md'), '# Project Notes\n', 'utf8');
    fs.writeFileSync(path.join(folderPath, '.env.local'), 'OPENAI_API_KEY=sk-secret-123456789012345\n', 'utf8');
    fs.symlinkSync('/etc/hosts', path.join(folderPath, 'escape-link'));

    const res1 = await ingestHostPathsIntoMembraneInbox([docPath, folderPath], {
      inboxDir,
      homeDir,
      // Missing clone binary exercises bounded copy_fallback deterministically
      cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
    });

    assert.equal(res1.inboxMountName, MEMBRANE_INBOX_MOUNT_NAME);
    assert.equal(res1.inboxGuestRoot, MEMBRANE_INBOX_GUEST_ROOT);
    assert.equal(res1.rejected.length, 0);
    assert.equal(res1.drops.length, 2);

    const fileDrop = res1.drops[0]!;
    assert.equal(fileDrop.fileName, 'Q3 Report.txt');
    assert.equal(fileDrop.guestPath, `${MEMBRANE_INBOX_GUEST_ROOT}/Q3 Report.txt`);
    assert.equal(fileDrop.isDirectory, false);
    assert.equal(fileDrop.cloneMethod, 'copy_fallback');
    assert.equal(fileDrop.status, 'pending');
    assert.ok(fileDrop.sizeBytes > 0);
    assert.equal('hostPath' in fileDrop, false, 'VmMembraneDropItem must NEVER expose hostPath');

    const dirDrop = res1.drops[1]!;
    assert.equal(dirDrop.fileName, 'project-pack');
    assert.equal(dirDrop.isDirectory, true);
    assert.equal(fs.existsSync(path.join(inboxDir, 'project-pack', 'sub', 'notes.md')), true);
    // Nested sensitive .env and symlink MUST be scrubbed from sandbox copy while host original stays untouched!
    assert.equal(fs.existsSync(path.join(inboxDir, 'project-pack', '.env.local')), false);
    assert.equal(fs.existsSync(path.join(inboxDir, 'project-pack', 'escape-link')), false);
    assert.equal(fs.existsSync(path.join(folderPath, '.env.local')), true, 'Host original MUST stay untouched');
    assert.equal(fs.lstatSync(path.join(folderPath, 'escape-link')).isSymbolicLink(), true);

    // Verify 0o700 permission on inboxDir
    const inboxStat = fs.lstatSync(inboxDir);
    assert.equal(inboxStat.mode & 0o077, 0);

    // Dropping the same filename again disambiguates cleanly preserving extension
    const res2 = await ingestHostPathsIntoMembraneInbox([docPath], {
      inboxDir,
      homeDir,
      cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
    });
    assert.equal(res2.drops.length, 1);
    assert.equal(res2.drops[0]!.fileName, 'Q3 Report-2.txt');
    assert.equal(res2.drops[0]!.guestPath, `${MEMBRANE_INBOX_GUEST_ROOT}/Q3 Report-2.txt`);

    // Mutating sandbox copy MUST NOT affect host original
    fs.writeFileSync(path.join(inboxDir, 'Q3 Report.txt'), 'mutated-in-vm', 'utf8');
    assert.equal(fs.readFileSync(docPath, 'utf8'), 'Revenue: $42,000\n');
  });
});

test('ingestHostPathsIntoMembraneInbox: enforces security redlines (symlinks, credentials, sensitive/system paths, batch cap, size cap)', async () => {
  await withTempSandbox(async ({ homeDir, inboxDir }) => {
    const safeDir = path.join(homeDir, 'Desktop');
    const sshDir = path.join(homeDir, '.ssh');
    const awsDir = path.join(homeDir, '.aws');
    fs.mkdirSync(safeDir, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(awsDir, { recursive: true });

    const normalFile = path.join(safeDir, 'ok.txt');
    fs.writeFileSync(normalFile, 'hello', 'utf8');

    // Sensitive filenames in a normal dir
    const envFile = path.join(safeDir, '.env');
    const pemFile = path.join(safeDir, 'prod.pem');
    const keyFile = path.join(safeDir, 'tls.key');
    const rsaFile = path.join(safeDir, 'id_rsa');
    const kdbxFile = path.join(safeDir, 'vault.kdbx');
    const p12File = path.join(safeDir, 'cert.p12');
    const pfxFile = path.join(safeDir, 'cert.pfx');
    for (const f of [envFile, pemFile, keyFile, rsaFile, kdbxFile, p12File, pfxFile]) {
      fs.writeFileSync(f, 'secret-data', 'utf8');
    }

    // Files inside sensitive dirs
    const sshConfig = path.join(sshDir, 'config');
    const awsConfig = path.join(awsDir, 'config');
    fs.writeFileSync(sshConfig, 'Host prod\n', 'utf8');
    fs.writeFileSync(awsConfig, '[default]\n', 'utf8');

    // Top-level symlink pointing to normal file
    const symlinkFile = path.join(safeDir, 'alias.txt');
    fs.symlinkSync(normalFile, symlinkFile);

    const res = await ingestHostPathsIntoMembraneInbox(
      [
        envFile,
        pemFile,
        keyFile,
        rsaFile,
        kdbxFile,
        p12File,
        pfxFile,
        sshConfig,
        awsConfig,
        symlinkFile,
        homeDir, // $HOME root dir
        '/etc/hosts', // system path
      ],
      {
        inboxDir,
        homeDir,
        cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
      },
    );

    assert.equal(res.drops.length, 0, 'Every sensitive/symlink/system item must be rejected');
    assert.equal(res.rejected.length, 12);
    assert.equal(res.rejected[0]!.code, 'FORBIDDEN_SENSITIVE_FILE');
    assert.equal(res.rejected[7]!.code, 'FORBIDDEN_SENSITIVE_PATH');
    assert.equal(res.rejected[9]!.code, 'SYMLINK_FORBIDDEN');
    assert.equal(res.rejected[10]!.code, 'FORBIDDEN_HOME_ROOT');
    assert.equal(res.rejected[11]!.code, 'FORBIDDEN_SYSTEM_PATH');

    // Batch limit (> 12 items) + size limit enforcement
    const bigFile = path.join(safeDir, 'big.txt');
    fs.writeFileSync(bigFile, 'x'.repeat(4096), 'utf8');
    const sizeRes = await ingestHostPathsIntoMembraneInbox([bigFile], {
      inboxDir,
      homeDir,
      cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
      maxFallbackCopyBytes: 1024,
    });
    assert.equal(sizeRes.drops.length, 0);
    assert.equal(sizeRes.rejected[0]!.code, 'SIZE_LIMIT_EXCEEDED');

    const manyPaths = Array.from({ length: 14 }, () => normalFile);
    const batchRes = await ingestHostPathsIntoMembraneInbox(manyPaths, {
      inboxDir,
      homeDir,
      cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
    });
    assert.equal(batchRes.drops.length, 12);
    assert.equal(batchRes.rejected.length, 2);
    assert.equal(batchRes.rejected[0]!.code, 'BATCH_LIMIT_EXCEEDED');

    // Sanitizer sanity check
    assert.equal(sanitizeMembraneFileName('..hidden/bad:name\x00.pdf'), 'hidden_bad_name_.pdf');
  });
});

test('ingestHostPathsIntoMembraneInbox: refuses symlink inboxDir and self-inbox drops', async () => {
  await withTempSandbox(async ({ root, homeDir, inboxDir }) => {
    const safeFile = path.join(homeDir, 'Desktop', 'a.txt');
    fs.mkdirSync(path.dirname(safeFile), { recursive: true });
    fs.writeFileSync(safeFile, 'ok', 'utf8');

    // Symlink inboxDir must throw fail-closed
    const realTarget = path.join(root, 'real-inbox');
    fs.mkdirSync(realTarget, { mode: 0o700 });
    const symInbox = path.join(root, 'sym-inbox');
    fs.symlinkSync(realTarget, symInbox);
    await assert.rejects(
      () => ingestHostPathsIntoMembraneInbox([safeFile], { inboxDir: symInbox, homeDir }),
      /symlink/i,
    );

    // Self-inbox drop must be rejected
    fs.mkdirSync(inboxDir, { mode: 0o700 });
    const insideInbox = path.join(inboxDir, 'already.txt');
    fs.writeFileSync(insideInbox, 'already-in-sandbox', 'utf8');
    const selfRes = await ingestHostPathsIntoMembraneInbox([insideInbox], {
      inboxDir,
      homeDir,
      cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
    });
    assert.equal(selfRes.drops.length, 0);
    assert.equal(selfRes.rejected[0]!.code, 'FORBIDDEN_SELF_INBOX');

    // APFS clone path MUST fail-closed (and delete partial dstDir!) if directory exceeds maxDirectoryEntries scrub limit
    const bigTree = path.join(homeDir, 'Desktop', 'big-tree');
    fs.mkdirSync(bigTree, { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(bigTree, `f${i}.txt`), 'ok', 'utf8');
    }
    fs.writeFileSync(path.join(bigTree, '.env'), 'SECRET=never-leave-in-sandbox\n', 'utf8');

    const fakeCloneBin = path.join(root, 'fake-clone.sh');
    fs.writeFileSync(fakeCloneBin, '#!/bin/sh\ncp -R "$1" "$2"\n', { mode: 0o700 });
    const entryLimitRes = await ingestHostPathsIntoMembraneInbox([bigTree], {
      inboxDir,
      homeDir,
      cloneBinaryPath: fakeCloneBin,
      maxDirectoryEntries: 4,
    });
    assert.equal(entryLimitRes.drops.length, 0, 'Oversized cloned dir must fail-closed instead of leaving unscrubbed files');
    assert.equal(entryLimitRes.rejected[0]!.code, 'SIZE_LIMIT_EXCEEDED');
    assert.equal(fs.existsSync(path.join(inboxDir, 'big-tree')), false, 'Rejected cloned dir must be cleaned up');
  });
});

test('resolveMembraneInboxDir passes folder-sandbox redlines and sandbox copies normalize read-only host files to 0o600/0o700 without touching originals', async () => {
  await withTempSandbox(async ({ homeDir }) => {
    // 1. Default inbox path lives under ~/Library/Caches/BatonPass/membrane-inbox/<vmId>,
    //    passing folder-sandbox / HostFolderPolicy without poking a hole in ~/Library/Application Support/BatonPass!
    const cacheInbox = resolveMembraneInboxDir('default', homeDir);
    const verified = ensureMembraneInboxDir(cacheInbox);
    assert.equal(fs.lstatSync(verified).mode & 0o777, 0o700);
    const grantCheck = validateHostFolderForGrant(verified, { homeDir });
    assert.equal(grantCheck.ok, true, `Expected membrane inbox to pass HostFolderPolicy/folder-sandbox: ${JSON.stringify(grantCheck)}`);

    // 2. Read-only 0o444 host file & 0o555 host folder become owner-writable 0o600/0o700 inside sandbox copy,
    //    while host originals keep their exact read-only permissions untouched!
    const workDir = path.join(homeDir, 'Documents');
    const roDir = path.join(workDir, 'ro-folder');
    fs.mkdirSync(roDir, { recursive: true });
    const roFile = path.join(workDir, 'invoice.txt');
    const roNested = path.join(roDir, 'sheet.csv');
    fs.writeFileSync(roFile, 'invoice-100', 'utf8');
    fs.writeFileSync(roNested, 'a,b\n1,2\n', 'utf8');
    fs.chmodSync(roFile, 0o444);
    fs.chmodSync(roNested, 0o444);
    fs.chmodSync(roDir, 0o555);

    try {
      const res = await ingestHostPathsIntoMembraneInbox([roFile, roDir], {
        inboxDir: verified,
        homeDir,
        cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
      });
      assert.equal(res.rejected.length, 0);
      assert.equal(res.drops.length, 2);

      const copyFileMode = fs.lstatSync(path.join(verified, 'invoice.txt')).mode & 0o777;
      const copyDirMode = fs.lstatSync(path.join(verified, 'ro-folder')).mode & 0o777;
      const copyNestedMode = fs.lstatSync(path.join(verified, 'ro-folder', 'sheet.csv')).mode & 0o777;
      assert.equal(copyFileMode, 0o600, 'Sandbox file copy must be owner-writable 0o600 with zero 0o077 exposure');
      assert.equal(copyDirMode, 0o700, 'Sandbox dir copy must be owner-rwx 0o700 with zero 0o077 exposure');
      assert.equal(copyNestedMode, 0o600, 'Nested sandbox file copy must be owner-writable 0o600');

      // Host originals stay 100% untouched read-only!
      assert.equal(fs.lstatSync(roFile).mode & 0o777, 0o444);
      assert.equal(fs.lstatSync(roDir).mode & 0o777, 0o555);
    } finally {
      // Restore write perms on temp fixture so rmSync cleanup succeeds cleanly
      try { fs.chmodSync(roDir, 0o700); } catch {}
      try { fs.chmodSync(roNested, 0o600); } catch {}
      try { fs.chmodSync(roFile, 0o600); } catch {}
    }
  });
});
