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
  resolveMembraneStagingDir,
  sanitizeMembraneFileName,
  writeAllFdSync,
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

test('P0-1: concurrent inbox reader NEVER sees unscrubbed secrets or partial directory; atomic publish only after staging scrub+verify', async () => {
  await withTempSandbox(async ({ root, homeDir, inboxDir }) => {
    fs.mkdirSync(inboxDir, { mode: 0o700 });
    const srcFolder = path.join(homeDir, 'Documents', 'staged-pack');
    fs.mkdirSync(path.join(srcFolder, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(srcFolder, '.env.marker'), 'MARKER_MUST_NEVER_BE_VISIBLE_IN_INBOX\n', 'utf8');
    fs.writeFileSync(path.join(srcFolder, 'nested', 'part1.txt'), 'part-1', 'utf8');
    fs.writeFileSync(path.join(srcFolder, 'nested', 'part2.txt'), 'part-2', 'utf8');
    fs.symlinkSync('/etc/hosts', path.join(srcFolder, 'bad-link'));

    // Slow clone helper that copies sensitive marker first, sleeps 80ms, then copies normal files
    const slowCloneBin = path.join(root, 'slow-clone.sh');
    fs.writeFileSync(
      slowCloneBin,
      [
        '#!/bin/sh',
        'set -e',
        'mkdir -p "$2/nested"',
        'cp "$1/.env.marker" "$2/.env.marker"',
        'ln -s /etc/hosts "$2/bad-link"',
        'cp "$1/nested/part1.txt" "$2/nested/part1.txt"',
        'sleep 0.08',
        'cp "$1/nested/part2.txt" "$2/nested/part2.txt"',
      ].join('\n') + '\n',
      { mode: 0o700 },
    );

    const observations: string[] = [];
    let sawMarkerOrPartial = false;
    let stopPolling = false;

    const readerPromise = (async () => {
      while (!stopPolling) {
        const publishedDir = path.join(inboxDir, 'staged-pack');
        if (fs.existsSync(publishedDir)) {
          const hasMarker = fs.existsSync(path.join(publishedDir, '.env.marker'));
          const hasLink = fs.existsSync(path.join(publishedDir, 'bad-link'));
          const hasPart1 = fs.existsSync(path.join(publishedDir, 'nested', 'part1.txt'));
          const hasPart2 = fs.existsSync(path.join(publishedDir, 'nested', 'part2.txt'));
          if (hasMarker || hasLink || !hasPart1 || !hasPart2) {
            sawMarkerOrPartial = true;
            observations.push(
              `VIOLATION marker=${hasMarker} link=${hasLink} p1=${hasPart1} p2=${hasPart2}`,
            );
          } else {
            observations.push('COMPLETE_CLEAN');
          }
        } else {
          observations.push('ABSENT');
        }
        await new Promise((r) => setTimeout(r, 2));
      }
    })();

    const res = await ingestHostPathsIntoMembraneInbox([srcFolder], {
      inboxDir,
      homeDir,
      cloneBinaryPath: slowCloneBin,
    });
    stopPolling = true;
    await readerPromise;

    assert.equal(res.rejected.length, 0);
    assert.equal(res.drops.length, 1);
    assert.equal(sawMarkerOrPartial, false, `Concurrent reader saw intermediate state: ${observations.join(', ')}`);
    assert.ok(observations.includes('ABSENT'), 'Reader should have observed absence during private staging');
    // Staging batch directory must be cleaned up after completion
    const stagingDir = resolveMembraneStagingDir(inboxDir);
    const leftovers = fs.readdirSync(stagingDir).filter((n) => n.startsWith('batch-'));
    assert.equal(leftovers.length, 0, `Expected staging batch dirs to be cleaned up: ${leftovers.join(', ')}`);
  });
});

test('P0-1: scrub permission error fails closed and NEVER deletes or clobbers pre-existing inbox files', async () => {
  await withTempSandbox(async ({ root, homeDir, inboxDir }) => {
    fs.mkdirSync(inboxDir, { mode: 0o700 });
    // Pre-existing folder with the exact same name in inboxDir
    const preExistingDir = path.join(inboxDir, 'dup-pack');
    fs.mkdirSync(preExistingDir, { mode: 0o700 });
    fs.writeFileSync(path.join(preExistingDir, 'keep.txt'), 'PREEXISTING_MUST_SURVIVE', 'utf8');

    const srcFolder = path.join(homeDir, 'Documents', 'dup-pack');
    fs.mkdirSync(srcFolder, { recursive: true });
    fs.writeFileSync(path.join(srcFolder, 'good.txt'), 'hello', 'utf8');
    fs.writeFileSync(path.join(srcFolder, '.env'), 'TOP_SECRET=1\n', 'utf8');

    const fakeCloneBin = path.join(root, 'fake-clone-perm.sh');
    fs.writeFileSync(fakeCloneBin, '#!/bin/sh\ncp -R "$1" "$2"\n', { mode: 0o700 });

    // Inject EACCES during unlinkSync of .env -> scrub MUST fail-closed (never publish unscrubbed .env!)
    const unlinkFailRes = await ingestHostPathsIntoMembraneInbox([srcFolder], {
      inboxDir,
      homeDir,
      cloneBinaryPath: fakeCloneBin,
      scrubFsOps: {
        unlinkSync: () => {
          throw Object.assign(new Error('EACCES: simulated permission denied'), { code: 'EACCES' });
        },
      },
    });
    assert.equal(unlinkFailRes.drops.length, 0, 'Scrub unlink failure must abort item fail-closed');
    assert.equal(unlinkFailRes.rejected.length, 1);
    assert.equal(unlinkFailRes.rejected[0]!.code, 'INGEST_FAILED');
    // Pre-existing inbox folder MUST remain 100% intact, and no dup-pack-2 may exist!
    assert.equal(fs.readFileSync(path.join(preExistingDir, 'keep.txt'), 'utf8'), 'PREEXISTING_MUST_SURVIVE');
    assert.equal(fs.existsSync(path.join(inboxDir, 'dup-pack-2')), false);

    // Inject EACCES during readdirSync -> scrub MUST fail-closed (never silently skip directory!)
    const readdirFailRes = await ingestHostPathsIntoMembraneInbox([srcFolder], {
      inboxDir,
      homeDir,
      cloneBinaryPath: fakeCloneBin,
      scrubFsOps: {
        readdirSync: () => {
          throw Object.assign(new Error('EACCES: simulated readdir denied'), { code: 'EACCES' });
        },
      },
    });
    assert.equal(readdirFailRes.drops.length, 0);
    assert.equal(readdirFailRes.rejected[0]!.code, 'INGEST_FAILED');
    assert.equal(fs.readFileSync(path.join(preExistingDir, 'keep.txt'), 'utf8'), 'PREEXISTING_MUST_SURVIVE');

    // Inject EPERM during chmodSync -> scrub MUST fail-closed!
    const chmodFailRes = await ingestHostPathsIntoMembraneInbox([srcFolder], {
      inboxDir,
      homeDir,
      cloneBinaryPath: fakeCloneBin,
      scrubFsOps: {
        chmodSync: () => {
          throw Object.assign(new Error('EPERM: simulated chmod denied'), { code: 'EPERM' });
        },
      },
    });
    assert.equal(chmodFailRes.drops.length, 0);
    assert.equal(chmodFailRes.rejected[0]!.code, 'INGEST_FAILED');
    assert.equal(fs.readFileSync(path.join(preExistingDir, 'keep.txt'), 'utf8'), 'PREEXISTING_MUST_SURVIVE');

    // Quota failure on clone path ALSO preserves pre-existing same-name inbox folder!
    const quotaFailRes = await ingestHostPathsIntoMembraneInbox([srcFolder], {
      inboxDir,
      homeDir,
      cloneBinaryPath: fakeCloneBin,
      maxDirectoryEntries: 1,
    });
    assert.equal(quotaFailRes.drops.length, 0);
    assert.equal(quotaFailRes.rejected[0]!.code, 'SIZE_LIMIT_EXCEEDED');
    assert.equal(fs.readFileSync(path.join(preExistingDir, 'keep.txt'), 'utf8'), 'PREEXISTING_MUST_SURVIVE');
  });
});

test('P0-1: POSIX short-write loop writes every byte without truncation, fails closed on 0-byte write, and concurrent same-name drops never clobber', async () => {
  await withTempSandbox(async ({ homeDir, inboxDir }) => {
    const workDir = path.join(homeDir, 'Documents');
    fs.mkdirSync(workDir, { recursive: true });

    const payload = Buffer.from('0123456789abcdef'.repeat(400), 'utf8'); // 6400 bytes
    const srcFile = path.join(workDir, 'report.bin');
    fs.writeFileSync(srcFile, payload);

    // 1. Direct writeAllFdSync short-write & zero-write tests
    const zeroWriteFd = fs.openSync(path.join(workDir, 'zero-test.tmp'), 'w');
    try {
      assert.throws(
        () => writeAllFdSync(zeroWriteFd, payload, 128, () => 0),
        /Short\/zero write/i,
      );
    } finally {
      fs.closeSync(zeroWriteFd);
    }

    // 2. Full ingest with simulated POSIX short-write (max 13 bytes per writeSync syscall!)
    let shortWriteCalls = 0;
    const shortWriteRes = await ingestHostPathsIntoMembraneInbox([srcFile], {
      inboxDir,
      homeDir,
      cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
      writeSyncImpl: (fd, buf, offset, length) => {
        shortWriteCalls += 1;
        return fs.writeSync(fd, buf, offset, Math.min(length, 13));
      },
    });
    assert.equal(shortWriteRes.rejected.length, 0);
    assert.equal(shortWriteRes.drops.length, 1);
    assert.ok(shortWriteCalls > 400, `Expected >400 short-write iterations, got ${shortWriteCalls}`);
    const publishedBytes = fs.readFileSync(path.join(inboxDir, shortWriteRes.drops[0]!.fileName));
    assert.equal(Buffer.compare(publishedBytes, payload), 0, 'Short-write copy must preserve 100% of bytes');

    // 3. Concurrent same-name drops publish atomically to distinct names without overwriting each other!
    const [r1, r2, r3] = await Promise.all([
      ingestHostPathsIntoMembraneInbox([srcFile], {
        inboxDir,
        homeDir,
        cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
      }),
      ingestHostPathsIntoMembraneInbox([srcFile], {
        inboxDir,
        homeDir,
        cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
      }),
      ingestHostPathsIntoMembraneInbox([srcFile], {
        inboxDir,
        homeDir,
        cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
      }),
    ]);
    const allNames = [
      shortWriteRes.drops[0]!.fileName,
      r1.drops[0]!.fileName,
      r2.drops[0]!.fileName,
      r3.drops[0]!.fileName,
    ];
    assert.equal(new Set(allNames).size, 4, `Concurrent drops must allocate 4 unique names: ${allNames.join(', ')}`);
    for (const name of allNames) {
      assert.equal(Buffer.compare(fs.readFileSync(path.join(inboxDir, name)), payload), 0);
    }

    // 4. Overlapping staging directory (inside inboxDir) is refused fail-closed
    await assert.rejects(
      () =>
        ingestHostPathsIntoMembraneInbox([srcFile], {
          inboxDir,
          stagingDir: path.join(inboxDir, '.bad-inside-staging'),
          homeDir,
          cloneBinaryPath: path.join(homeDir, 'nonexistent-clone-bin'),
        }),
      /overlapping/i,
    );
  });
});
