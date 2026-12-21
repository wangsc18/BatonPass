import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SharedFolderGrant } from '@batonpass/protocol';
import {
  ApfsFolderTimeMachine,
  buildFolderHandoffBrief,
  CAS_MANIFEST_MARKER_FILENAME,
  CoEditMembraneTracker,
  extractManifestSha256SetAsync,
  FastFsClient,
  isCasSnapshotPath,
  isEntryNonRacy,
  parseCasSealOutput,
  parseCloneBatchOutput,
  parseDiffOutput,
  parseDiffPathsOutput,
  parseHashBatchOutput,
  parseManifestV1,
  parseScanOutput,
  readManifestV1File,
  resolveSnapshotFile,
  serializeManifestV1,
  writeManifestV1Atomic,
} from '../src/index.js';

function withTempTurboDir(
  fn: (ctx: { tmpRoot: string; homeDir: string; snapsDir: string }) => Promise<void>,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-stage5a-turbo-'));
  const homeDir = path.join(tmpRoot, 'home');
  const snapsDir = path.join(tmpRoot, 'snapshots');
  fs.mkdirSync(homeDir, { recursive: true });
  return Promise.resolve()
    .then(() => fn({ tmpRoot, homeDir, snapsDir }))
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

describe('Stage 5A Turbo Core: Hybrid Materialized/CAS APFS TimeMachine, Two-Phase GC, Racy Window & FastFsClient', () => {
  it('auto-selects materialized (<= threshold) vs incremental CAS (> threshold), skips .git/.GIT, resolves files, integrates handoff/coedit, and restores with strict_hash verified=true', async () => {
    await withTempTurboDir(async ({ homeDir, snapsDir }) => {
      // 1. Small folder (<= 128 files) -> materialized `data/` + `stat-index.nul`
      const smallDir = path.join(homeDir, 'Projects', 'small');
      fs.mkdirSync(path.join(smallDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(smallDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(smallDir, 'hello.txt'), 'small-v1\n');

      // 2. Medium/large folder (> 128 files) -> CAS `manifest.nul` + `_objects/<aa>/<sha256>`
      const largeDir = path.join(homeDir, 'Projects', 'large');
      fs.mkdirSync(path.join(largeDir, '.git'), { recursive: true });
      fs.mkdirSync(path.join(largeDir, '.GIT'), { recursive: true });
      fs.mkdirSync(path.join(largeDir, 'src', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(largeDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(largeDir, '.GIT', 'config'), '[core]\n');
      for (let i = 0; i < 140; i += 1) {
        const sub = i % 2 === 0 ? 'src' : path.join('src', 'sub');
        fs.writeFileSync(path.join(largeDir, sub, `mod_${i}.ts`), `export const n = ${i};\n`, {
          mode: i === 0 ? 0o755 : 0o644,
        });
      }
      fs.symlinkSync('mod_0.ts', path.join(largeDir, 'src', 'entry-link'));

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node-fallback',
        homeDir,
        casThreshold: 128,
        maxSnapshotsPerGrant: 5,
      });

      try {
        const smallGrant = makeGrant('g-small', smallDir, 'Small');
        const largeGrant = makeGrant('g-large', largeDir, 'Large');

        const sSmall = await tm.createSnapshot(smallGrant, 'small-v1');
        assert.equal(isCasSnapshotPath(sSmall.snapshotPath), false);
        assert.equal(fs.existsSync(path.join(sSmall.snapshotPath, 'hello.txt')), true);
        assert.equal(fs.existsSync(path.join(path.dirname(sSmall.snapshotPath), 'stat-index.nul')), true);

        const sLarge1 = await tm.createSnapshot(largeGrant, 'large-v1');
        assert.equal(isCasSnapshotPath(sLarge1.snapshotPath), true);
        assert.equal(sLarge1.fileCount, 141); // 140 files + 1 symlink; .git/.GIT excluded!
        assert.equal(
          fs.existsSync(path.join(sLarge1.snapshotPath, CAS_MANIFEST_MARKER_FILENAME)),
          true,
        );
        assert.equal(fs.lstatSync(sLarge1.snapshotPath).isDirectory(), true);

        // Verify resolveSnapshotFile resolves regular files & symlinks from CAS and blocks traversal
        const resolved0 = resolveSnapshotFile(sLarge1.snapshotPath, 'src/mod_0.ts');
        assert.equal(resolved0.kind, 'file');
        if (resolved0.kind === 'file') {
          assert.equal(fs.readFileSync(resolved0.absPath, 'utf8'), 'export const n = 0;\n');
          assert.equal(resolved0.mode, 0o755);
        }
        const resolvedLink = resolveSnapshotFile(sLarge1.snapshotPath, 'src/entry-link');
        assert.equal(resolvedLink.kind, 'symlink');
        if (resolvedLink.kind === 'symlink') {
          assert.equal(resolvedLink.linkTarget, 'mod_0.ts');
        }
        assert.equal(resolveSnapshotFile(sLarge1.snapshotPath, '../meta.json').kind, 'missing');
        assert.equal(resolveSnapshotFile(sLarge1.snapshotPath, '.git/HEAD').kind, 'missing');

        // Mutate 1 file, add 1 file, delete 1 file, mutate .git/HEAD
        fs.writeFileSync(path.join(largeDir, 'src', 'mod_0.ts'), 'export const n = 999;\n');
        fs.writeFileSync(path.join(largeDir, 'src', 'brand-new.ts'), 'export const fresh = true;\n');
        fs.unlinkSync(path.join(largeDir, 'src', 'sub', 'mod_1.ts'));
        fs.writeFileSync(path.join(largeDir, '.git', 'HEAD'), 'ref: refs/heads/keep-my-git\n');

        // Both sync previewDiff and async previewDiffAsync report exact same diff (skipping .git)
        const syncDiff = tm.previewDiff(largeDir, sLarge1.snapshotPath);
        const asyncDiff = await tm.previewDiffAsync(largeDir, sLarge1.snapshotPath);
        const expectedDiff = {
          added: ['src/brand-new.ts'],
          modified: ['src/mod_0.ts'],
          deleted: ['src/sub/mod_1.ts'],
          skippedGit: true,
        };
        assert.deepEqual(syncDiff, expectedDiff);
        assert.deepEqual(asyncDiff, expectedDiff);

        // Tier-1 O(k) point-to-point diffPathsAsync detects individual paths & flags directory hits
        const patch = await tm.diffPathsAsync(largeDir, sLarge1.snapshotPath, [
          'src/mod_0.ts',
          'src/brand-new.ts',
          'src/sub/mod_1.ts',
          'src/mod_2.ts',
          '.git/HEAD',
        ]);
        assert.equal(patch.requiresFullScan, false);
        assert.deepEqual(patch.added, ['src/brand-new.ts']);
        assert.deepEqual(patch.modified, ['src/mod_0.ts']);
        assert.deepEqual(patch.deleted, ['src/sub/mod_1.ts']);
        assert.deepEqual(patch.unchanged, ['src/mod_2.ts']);

        const dirPatch = await tm.diffPathsAsync(largeDir, sLarge1.snapshotPath, ['src/sub']);
        assert.equal(dirPatch.requiresFullScan, true);

        // folder-handoff & coedit-membrane read CAS snapshot baseline transparently!
        const brief = buildFolderHandoffBrief({
          grant: largeGrant,
          diff: syncDiff,
          snapshotPath: sLarge1.snapshotPath,
        });
        assert.equal(brief.totalChangedCount, 3);
        const modEntry = brief.folders[0]!.entries.find((e) => e.relPath === 'src/mod_0.ts');
        assert.ok(modEntry?.excerpt?.includes('0') && modEntry?.excerpt?.includes('999'));

        const coedit = new CoEditMembraneTracker();
        coedit.handleFsEvent({
          mountName: largeGrant.mountName,
          hostRootDir: largeDir,
          relativePath: 'src/mod_0.ts',
          snapshotPath: sLarge1.snapshotPath,
        });
        const diffs = coedit.getRecentDiffs();
        assert.equal(diffs.length, 1);
        assert.equal(diffs[0]!.changeType, 'modified');
        assert.ok(diffs[0]!.diffPreview?.includes('n = 0'));
        assert.ok(diffs[0]!.diffPreview?.includes('n = 999'));
        coedit.dispose();

        // Restore from CAS snapshot -> restores contents, modes (0o755!), symlinks, deletes brand-new, preserves .git!
        const restored = await tm.restoreSnapshot(largeGrant, sLarge1.snapshotId);
        assert.equal(restored.verified, true);
        assert.deepEqual(restored.verifiedDiff, {
          added: [],
          modified: [],
          deleted: [],
          skippedGit: true,
        });
        assert.equal(fs.readFileSync(path.join(largeDir, 'src', 'mod_0.ts'), 'utf8'), 'export const n = 0;\n');
        assert.equal(fs.lstatSync(path.join(largeDir, 'src', 'mod_0.ts')).mode & 0o777, 0o755);
        assert.equal(fs.existsSync(path.join(largeDir, 'src', 'brand-new.ts')), false);
        assert.equal(
          fs.readFileSync(path.join(largeDir, 'src', 'sub', 'mod_1.ts'), 'utf8'),
          'export const n = 1;\n',
        );
        assert.equal(
          fs.readFileSync(path.join(largeDir, '.git', 'HEAD'), 'utf8'),
          'ref: refs/heads/keep-my-git\n',
        );
      } finally {
        tm.dispose();
      }
    });
  });

  it('enforces racy-clean timestamp window (detects equal-length edits within 10ms / 1s quantum) without false short-circuit', async () => {
    await withTempTurboDir(async ({ tmpRoot, homeDir, snapsDir }) => {
      // Pure unit check on nanosecond & coarse 1-second racy boundaries
      assert.equal(
        isEntryNonRacy({ mtimeNsec: 500_000_000n, ctimeSec: 100n, ctimeNsec: 495_000_000n }, 100n, 500_000_000n),
        false,
        'Within 10ms margin MUST be treated as racy',
      );
      assert.equal(
        isEntryNonRacy({ mtimeNsec: 500_000_000n, ctimeSec: 100n, ctimeNsec: 480_000_000n }, 100n, 500_000_000n),
        true,
        'Older than 10ms margin on ns FS is non-racy',
      );
      assert.equal(
        isEntryNonRacy({ mtimeNsec: 0n, ctimeSec: 99n, ctimeNsec: 0n }, 100n, 0n),
        false,
        'Coarse 1s FS within 1s margin MUST be treated as racy',
      );
      assert.equal(
        isEntryNonRacy({ mtimeNsec: 0n, ctimeSec: 98n, ctimeNsec: 0n }, 100n, 0n),
        true,
        'Coarse 1s FS older than 1s margin is non-racy',
      );

      // End-to-end equal-length overwrite right inside the racy window of a CAS manifest
      const workDir = path.join(homeDir, 'Projects', 'racy');
      fs.mkdirSync(workDir, { recursive: true });
      const filePath = path.join(workDir, 'same-len.txt');
      fs.writeFileSync(filePath, 'AAAA-1111', 'utf8');

      const stBefore = fs.lstatSync(filePath, { bigint: true });
      const snapStartSec = stBefore.ctimeNs / 1_000_000_000n;
      const snapStartNsec = stBefore.ctimeNs % 1_000_000_000n;

      const manifestPath = path.join(tmpRoot, 'racy-manifest.nul');
      const objectsDir = path.join(tmpRoot, 'objects');
      fs.mkdirSync(objectsDir, { recursive: true });
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
        defaultStorageMode: 'cas_manifest',
      });
      const fast = new FastFsClient({ binaryPath: '/nonexistent/force-node' });

      try {
        // Craft manifest with exact same (dev, ino, size, mtime, ctime) as live file,
        // and snapStart == file.ctime (inside 10ms racy window!) with DIFFERENT sha256!
        writeManifestV1Atomic(manifestPath, {
          snapStartSec,
          snapStartNsec,
          entries: new Map([
            [
              'same-len.txt',
              {
                kind: 'file',
                relPath: 'same-len.txt',
                dev: stBefore.dev,
                ino: stBefore.ino,
                size: Number(stBefore.size),
                mode: Number(stBefore.mode & 0o777n),
                mtimeSec: stBefore.mtimeNs / 1_000_000_000n,
                mtimeNsec: stBefore.mtimeNs % 1_000_000_000n,
                ctimeSec: stBefore.ctimeNs / 1_000_000_000n,
                ctimeNsec: stBefore.ctimeNs % 1_000_000_000n,
                sha256: '0'.repeat(64), // differs from live content even though stat tuple is identical!
              },
            ],
          ]),
        });

        const diffSync = fast.diffManifestSync(workDir, manifestPath, objectsDir, { strictHash: false });
        const diffAsync = await fast.diffManifestAsync(workDir, manifestPath, objectsDir, { strictHash: false });
        assert.deepEqual(diffSync.modified, ['same-len.txt']);
        assert.deepEqual(diffAsync.modified, ['same-len.txt']);

        // Also verify equal-length overwrite immediately after createSnapshot is detected
        const grant = makeGrant('g-racy', workDir, 'Racy');
        const snap = await tm.createSnapshot(grant, 'racy-snap');
        fs.writeFileSync(filePath, 'BBBB-2222', 'utf8'); // exact same 9-byte length!
        const liveDiff = await tm.previewDiffAsync(workDir, snap.snapshotPath);
        assert.deepEqual(liveDiff.modified, ['same-len.txt']);
      } finally {
        tm.dispose();
        fast.dispose();
      }
    });
  });

  it('prunes via two-phase _retiring/ rename and asynchronously reclaims orphan CAS blobs respecting grace period', async () => {
    await withTempTurboDir(async ({ homeDir, snapsDir }) => {
      const dir = path.join(homeDir, 'Projects', 'gc-repo');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'shared.txt'), 'constant-across-all-snaps\n');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
        defaultStorageMode: 'cas_manifest',
        maxSnapshotsPerGrant: 2,
        gcGraceMs: 60_000, // 60s grace period
      });

      try {
        const grant = makeGrant('g-gc', dir, 'GcRepo');
        const countObjects = (): number => {
          const objDir = path.join(snapsDir, grant.id, '_objects');
          if (!fs.existsSync(objDir)) return 0;
          let count = 0;
          for (const pre of fs.readdirSync(objDir)) {
            const p = path.join(objDir, pre);
            if (!fs.lstatSync(p).isDirectory()) continue;
            count += fs.readdirSync(p).filter((n) => /^[0-9a-f]{64}$/.test(n)).length;
          }
          return count;
        };

        // Create 4 snapshots with unique versions of changing.txt -> 2 newest survive, 2 oldest pruned to _retiring/
        for (let i = 1; i <= 4; i += 1) {
          fs.writeFileSync(path.join(dir, 'changing.txt'), `unique-version-${i}\n`);
          await new Promise((r) => setTimeout(r, 5));
          await tm.createSnapshot(grant, `s${i}`);
        }

        const surviving = tm.listSnapshots(grant.id);
        assert.equal(surviving.length, 2, 'Only 2 newest snapshots should remain visible immediately after prune');

        // With 60s grace period active, _retiring/ envelopes are deleted but fresh unreferenced blobs wait out grace window
        await tm.flushPendingGc({ ignoreGracePeriod: false });
        const retiringDir = path.join(snapsDir, grant.id, '_retiring');
        const retiringLeft = fs.existsSync(retiringDir) ? fs.readdirSync(retiringDir) : [];
        assert.equal(retiringLeft.length, 0, '_retiring/ envelopes must be removed asynchronously');
        assert.equal(countObjects(), 5, 'All 5 blobs (1 shared + 4 unique) stay during 60s grace window');

        // Once grace period elapses (ignoreGracePeriod: true), 2 unreferenced blobs are reclaimed while 3 reachable survive!
        await tm.flushPendingGc({ ignoreGracePeriod: true });
        assert.equal(countObjects(), 3, 'Exactly 3 reachable blobs (1 shared + 2 surviving versions) must remain');

        // Surviving snapshots remain 100% restorable & verified!
        fs.writeFileSync(path.join(dir, 'changing.txt'), 'dirty-after-gc\n');
        const oldestSurviving = surviving[surviving.length - 1]!;
        const res = await tm.restoreSnapshot(grant, oldestSurviving.snapshotId);
        assert.equal(res.verified, true);
        assert.equal(fs.readFileSync(path.join(dir, 'changing.txt'), 'utf8'), 'unique-version-3\n');
      } finally {
        tm.dispose();
      }
    });
  });

  it('validates all binary NUL-delimited wire parsers and persistent --daemon framing, reuse, error handling & clean dispose', async () => {
    await withTempTurboDir(async ({ tmpRoot }) => {
      // 1. Parser round-trip checks
      const sampleManifest = {
        snapStartSec: 1750000100n,
        snapStartNsec: 123456789n,
        entries: new Map<string, any>([
          [
            'dir/file with\ttab.txt',
            {
              kind: 'file',
              relPath: 'dir/file with\ttab.txt',
              dev: 16777234n,
              ino: 99887766n,
              size: 42,
              mode: 0o644,
              mtimeSec: 1750000090n,
              mtimeNsec: 111n,
              ctimeSec: 1750000090n,
              ctimeNsec: 222n,
              sha256: 'a'.repeat(64),
            },
          ],
          [
            'dir/sym',
            {
              kind: 'symlink',
              relPath: 'dir/sym',
              mode: 0o777,
              linkTarget: '../target\twith\ttab',
            },
          ],
        ]),
      };
      const serialized = serializeManifestV1(sampleManifest);
      const reparsed = parseManifestV1(serialized);
      assert.equal(reparsed.snapStartSec, 1750000100n);
      assert.equal(reparsed.snapStartNsec, 123456789n);
      assert.equal(reparsed.entries.get('dir/file with\ttab.txt')?.kind, 'file');
      assert.equal(
        (reparsed.entries.get('dir/sym') as { linkTarget: string })?.linkTarget,
        '../target\twith\ttab',
      );

      const parsedScan = parseScanOutput(
        Buffer.from('F\t1\t2\t10\t0644\t100\t0\t100\t0\ta.txt\0L\t0777\tl\0dest\0S\t2\t10\t200\t5\0'),
      );
      assert.equal(parsedScan.fileCount, 2);
      assert.equal(parsedScan.totalBytes, 10);
      assert.equal(parsedScan.entries.size, 2);

      const parsedDiff = parseDiffOutput(Buffer.from('A\tnew.txt\0M\tmod.txt\0D\tdel.txt\0END\0'));
      assert.deepEqual(parsedDiff, {
        added: ['new.txt'],
        modified: ['mod.txt'],
        deleted: ['del.txt'],
        skippedGit: true,
      });

      const parsedSeal = parseCasSealOutput(
        Buffer.from('S\t10\t1024\t8\t2\tapfs_clonefile\t1750000000\t42\0'),
      );
      assert.equal(parsedSeal.reusedCount, 8);
      assert.equal(parsedSeal.clonedCount, 2);
      assert.equal(parsedSeal.method, 'apfs_clonefile');

      const parsedHash = parseHashBatchOutput(
        Buffer.from(`H\t${'b'.repeat(64)}\t123\0E\t2\0`),
      );
      assert.deepEqual(parsedHash, [
        { ok: true, sha256: 'b'.repeat(64), size: 123 },
        { ok: false, errno: 2 },
      ]);

      const parsedClone = parseCloneBatchOutput(Buffer.from('OK\0EXISTS\0ERR\t18\0'));
      assert.deepEqual(parsedClone, ['OK', 'EXISTS', { error: 18 }]);

      // 2. End-to-end persistent --daemon wire protocol test using a mock executable speaking exact #297 protocol
      const mockDaemonBin = path.join(tmpRoot, 'mock-turbo-clone');
      const daemonScript = `#!${process.execPath}
if (process.argv[2] !== '--daemon') process.exit(2);
let buf = Buffer.alloc(0);
function writeFrame(status, payloadBuf) {
  process.stdout.write(status + '\\t' + payloadBuf.length + '\\n');
  // Emit in 2 chunks to exercise chunked binary reassembly
  const mid = Math.floor(payloadBuf.length / 2);
  if (mid > 0) process.stdout.write(payloadBuf.subarray(0, mid));
  if (payloadBuf.length > mid) process.stdout.write(payloadBuf.subarray(mid));
}
function tryConsume() {
  while (true) {
    const z1 = buf.indexOf(0);
    if (z1 === -1) return;
    const z2 = buf.indexOf(0, z1 + 1);
    if (z2 === -1) return;
    const cmd = buf.subarray(0, z1).toString('utf8');
    const argc = Number(buf.subarray(z1 + 1, z2).toString('utf8'));
    let pos = z2 + 1;
    const args = [];
    for (let i = 0; i < argc; i++) {
      const zn = buf.indexOf(0, pos);
      if (zn === -1) return;
      args.push(buf.subarray(pos, zn).toString('utf8'));
      pos = zn + 1;
    }
    buf = buf.subarray(pos);
    if (cmd === 'QUIT') {
      process.exit(0);
    } else if (cmd === 'DIFF') {
      writeFrame('OK', Buffer.from('A\\tadded_by_daemon.txt\\0M\\tpid_' + process.pid + '.txt\\0END\\0'));
    } else if (cmd === 'HASH_BATCH') {
      const out = args.map(() => 'H\\t' + 'c'.repeat(64) + '\\t7\\0').join('');
      writeFrame('OK', Buffer.from(out));
    } else if (cmd === 'CLONE_BATCH') {
      const skip = args[0] === '--skip-existing';
      const pairs = (skip ? args.slice(1) : args).length / 2;
      writeFrame('OK', Buffer.from(Array.from({ length: pairs }, () => 'OK\\0').join('')));
    } else {
      writeFrame('ERR', Buffer.from('unknown cmd ' + cmd));
    }
  }
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  tryConsume();
});
process.stdin.on('end', () => process.exit(0));
`;
      fs.writeFileSync(mockDaemonBin, daemonScript, { mode: 0o700 });

      const client = new FastFsClient({ binaryPath: mockDaemonBin, timeoutMs: 5_000 });
      try {
        const d1 = await client.diffAsync('/a', '/b');
        const d2 = await client.diffAsync('/a', '/b');
        assert.equal(client.isDaemonRunning(), true, 'Daemon should stay persistently alive across calls');
        assert.deepEqual(d1.added, ['added_by_daemon.txt']);
        // Identical PID proves the exact same persistent daemon handled both requests with 0 extra forks!
        assert.deepEqual(d1.modified, d2.modified);

        const hashes = await client.hashBatchAsync(['/p1', '/p2']);
        assert.equal(hashes.length, 2);
        assert.deepEqual(hashes[0], { ok: true, sha256: 'c'.repeat(64), size: 7 });

        const clones = await client.cloneBatchAsync([
          { src: '/s1', dst: '/d1' },
          { src: '/s2', dst: '/d2' },
        ]);
        assert.deepEqual(clones, ['OK', 'OK']);
      } finally {
        client.dispose();
      }
      assert.equal(client.isDaemonRunning(), false, 'dispose() must shut down daemon cleanly');
    });
  });

  it('routes DIFF_PATHS through persistent Turbo-v2 daemon, parses all records, and degrades cleanly on Turbo-v1 binaries without poisoning DIFF_MANIFEST', async () => {
    await withTempTurboDir(async ({ tmpRoot, homeDir, snapsDir }) => {
      // 1. Wire parser checks (including embedded tabs in relPath, FULL + END, and truncated rejection)
      const parsedPaths = parseDiffPathsOutput(
        Buffer.from('A\tnew.ts\0M\tdir/file with\ttab.ts\0D\tgone.ts\0U\tsame.ts\0FULL\0END\0'),
      );
      assert.deepEqual(parsedPaths, {
        added: ['new.ts'],
        modified: ['dir/file with\ttab.ts'],
        deleted: ['gone.ts'],
        unchanged: ['same.ts'],
        requiresFullScan: true,
      });
      assert.throws(() => parseDiffPathsOutput(Buffer.from('A\tnew.ts\0')), /missing END/);

      // Prepare a real CAS snapshot so `ApfsFolderTimeMachine.diffPathsAsync` has a valid manifest.nul
      const repoDir = path.join(homeDir, 'Projects', 'diff-paths-repo');
      fs.mkdirSync(path.join(repoDir, 'src', 'nested'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'keep.ts'), 'export const keep = 1;\n');
      fs.writeFileSync(path.join(repoDir, 'src', 'mod.ts'), 'export const mod = 1;\n');
      fs.writeFileSync(path.join(repoDir, 'src', 'nested', 'gone.ts'), 'export const gone = 1;\n');
      fs.writeFileSync(path.join(repoDir, 'src', 'tab\tname.ts'), 'tab-v1\n');

      const seedTm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/seed-node',
        homeDir,
        defaultStorageMode: 'cas_manifest',
      });
      const grant = makeGrant('g-diffpaths', repoDir, 'DiffPaths');
      const snap = await seedTm.createSnapshot(grant, 'v1');
      seedTm.dispose();

      // Mutate live workspace
      fs.writeFileSync(path.join(repoDir, 'src', 'mod.ts'), 'export const mod = 222;\n');
      fs.writeFileSync(path.join(repoDir, 'src', 'added.ts'), 'export const added = true;\n');
      fs.unlinkSync(path.join(repoDir, 'src', 'nested', 'gone.ts'));
      fs.writeFileSync(path.join(repoDir, 'src', 'tab\tname.ts'), 'tab-v2-changed\n');

      // 2. Mock Turbo-v2 daemon supporting DIFF_PATHS (logs exact received args)
      const v2LogPath = path.join(tmpRoot, 'v2-calls.jsonl');
      const mockV2Bin = path.join(tmpRoot, 'mock-turbo-v2');
      const mockV2Script = `#!${process.execPath}
import fs from 'node:fs';
if (process.argv[2] !== '--daemon') process.exit(2);
const logPath = ${JSON.stringify(v2LogPath)};
let buf = Buffer.alloc(0);
function writeFrame(status, payloadBuf) {
  process.stdout.write(status + '\\t' + payloadBuf.length + '\\n');
  if (payloadBuf.length > 0) process.stdout.write(payloadBuf);
}
function tryConsume() {
  while (true) {
    const z1 = buf.indexOf(0);
    if (z1 === -1) return;
    const z2 = buf.indexOf(0, z1 + 1);
    if (z2 === -1) return;
    const cmd = buf.subarray(0, z1).toString('utf8');
    const argc = Number(buf.subarray(z1 + 1, z2).toString('utf8'));
    let pos = z2 + 1;
    const args = [];
    for (let i = 0; i < argc; i++) {
      const zn = buf.indexOf(0, pos);
      if (zn === -1) return;
      args.push(buf.subarray(pos, zn).toString('utf8'));
      pos = zn + 1;
    }
    buf = buf.subarray(pos);
    if (cmd === 'QUIT') process.exit(0);
    fs.appendFileSync(logPath, JSON.stringify({ cmd, args, pid: process.pid }) + '\\n');
    if (cmd === 'DIFF_PATHS') {
      const rels = args.slice(3);
      if (rels.includes('src/nested')) {
        writeFrame('OK', Buffer.from('FULL\\0END\\0'));
      } else {
        writeFrame('OK', Buffer.from('A\\tsrc/added.ts\\0M\\tsrc/mod.ts\\0D\\tsrc/nested/gone.ts\\0U\\tsrc/keep.ts\\0END\\0'));
      }
    } else {
      writeFrame('ERR', Buffer.from('unknown daemon command "' + cmd + '"'));
    }
  }
}
process.stdin.on('data', (c) => { buf = Buffer.concat([buf, c]); tryConsume(); });
process.stdin.on('end', () => process.exit(0));
`;
      fs.writeFileSync(mockV2Bin, mockV2Script, { mode: 0o700 });

      const v2Tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: mockV2Bin,
        homeDir,
      });
      try {
        const patch = await v2Tm.diffPathsAsync(repoDir, snap.snapshotPath, [
          'src/added.ts',
          'src/mod.ts',
          'src/nested/gone.ts',
          'src/keep.ts',
          '.git/HEAD',
          '../escape',
        ]);
        assert.deepEqual(patch, {
          added: ['src/added.ts'],
          modified: ['src/mod.ts'],
          deleted: ['src/nested/gone.ts'],
          unchanged: ['src/keep.ts'],
          requiresFullScan: false,
        });

        const dirPatch = await v2Tm.diffPathsAsync(repoDir, snap.snapshotPath, ['src/nested']);
        assert.equal(dirPatch.requiresFullScan, true);

        const calls = fs
          .readFileSync(v2LogPath, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { cmd: string; args: string[]; pid: number });
        assert.equal(calls.length, 2);
        assert.equal(calls[0]!.cmd, 'DIFF_PATHS');
        assert.equal(calls[0]!.pid, calls[1]!.pid, 'Both DIFF_PATHS calls must reuse one daemon PID');
        // Verify `.git/HEAD` and `../escape` were stripped before hitting native daemon
        assert.deepEqual(calls[0]!.args.slice(3), [
          'src/added.ts',
          'src/mod.ts',
          'src/nested/gone.ts',
          'src/keep.ts',
        ]);
      } finally {
        v2Tm.dispose();
      }

      // 3. Mock Turbo-v1 daemon (knows DIFF_MANIFEST, rejects DIFF_PATHS with `unknown daemon command "DIFF_PATHS"`)
      const v1LogPath = path.join(tmpRoot, 'v1-calls.jsonl');
      const mockV1Bin = path.join(tmpRoot, 'mock-turbo-v1');
      const mockV1Script = `#!${process.execPath}
import fs from 'node:fs';
if (process.argv[2] !== '--daemon') process.exit(2);
const logPath = ${JSON.stringify(v1LogPath)};
let buf = Buffer.alloc(0);
function writeFrame(status, payloadBuf) {
  process.stdout.write(status + '\\t' + payloadBuf.length + '\\n');
  if (payloadBuf.length > 0) process.stdout.write(payloadBuf);
}
function tryConsume() {
  while (true) {
    const z1 = buf.indexOf(0);
    if (z1 === -1) return;
    const z2 = buf.indexOf(0, z1 + 1);
    if (z2 === -1) return;
    const cmd = buf.subarray(0, z1).toString('utf8');
    const argc = Number(buf.subarray(z1 + 1, z2).toString('utf8'));
    let pos = z2 + 1;
    const args = [];
    for (let i = 0; i < argc; i++) {
      const zn = buf.indexOf(0, pos);
      if (zn === -1) return;
      args.push(buf.subarray(pos, zn).toString('utf8'));
      pos = zn + 1;
    }
    buf = buf.subarray(pos);
    if (cmd === 'QUIT') process.exit(0);
    fs.appendFileSync(logPath, JSON.stringify({ cmd, pid: process.pid }) + '\\n');
    if (cmd === 'DIFF_MANIFEST') {
      writeFrame('OK', Buffer.from('A\\tfrom_v1_daemon.ts\\0END\\0'));
    } else {
      writeFrame('ERR', Buffer.from('unknown daemon command "' + cmd + '"'));
    }
  }
}
process.stdin.on('data', (c) => { buf = Buffer.concat([buf, c]); tryConsume(); });
process.stdin.on('end', () => process.exit(0));
`;
      fs.writeFileSync(mockV1Bin, mockV1Script, { mode: 0o700 });

      const v1Tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: mockV1Bin,
        homeDir,
      });
      try {
        // First call probes DIFF_PATHS -> gets unknown command -> falls back cleanly to chunked async Node lookup
        const fallback1 = await v1Tm.diffPathsAsync(repoDir, snap.snapshotPath, [
          'src/added.ts',
          'src/mod.ts',
          'src/nested/gone.ts',
          'src/keep.ts',
          'src/tab\tname.ts',
        ]);
        assert.equal(fallback1.requiresFullScan, false);
        assert.deepEqual(fallback1.added, ['src/added.ts']);
        assert.deepEqual(fallback1.modified.sort(), ['src/mod.ts', 'src/tab\tname.ts']);
        assert.deepEqual(fallback1.deleted, ['src/nested/gone.ts']);
        assert.deepEqual(fallback1.unchanged, ['src/keep.ts']);

        // Directory prefix hit in async Node fallback must still escalate `requiresFullScan: true`
        const fallbackDir = await v1Tm.diffPathsAsync(repoDir, snap.snapshotPath, ['src/nested']);
        assert.equal(fallbackDir.requiresFullScan, true);

        // Existing DIFF_MANIFEST must STILL run on the Turbo-v1 daemon (not poisoned by DIFF_PATHS fallback!)
        const fullFromV1 = await v1Tm.previewDiffAsync(repoDir, snap.snapshotPath);
        assert.deepEqual(fullFromV1.added, ['from_v1_daemon.ts']);

        const v1Calls = fs
          .readFileSync(v1LogPath, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { cmd: string; pid: number });
        assert.equal(
          v1Calls.filter((c) => c.cmd === 'DIFF_PATHS').length,
          1,
          'DIFF_PATHS unsupported must be cached after first probe',
        );
        assert.equal(
          v1Calls.filter((c) => c.cmd === 'DIFF_MANIFEST').length,
          1,
          'DIFF_MANIFEST must remain routed to Turbo-v1 daemon',
        );
      } finally {
        v1Tm.dispose();
      }
    });
  });

  it('extracts reachable CAS sha256s asynchronously with zero-BigInt scanning, resists symlink F\\t spoofing, and avoids main-thread event-loop stalls during GC', async () => {
    await withTempTurboDir(async ({ homeDir, snapsDir }) => {
      const grantId = 'g-async-gc';
      const grantRoot = path.join(snapsDir, grantId);
      const objectsDir = path.join(grantRoot, '_objects');
      fs.mkdirSync(objectsDir, { recursive: true, mode: 0o700 });

      const hexSha = (n: number): string => n.toString(16).padStart(64, '0');
      const keptSha = hexSha(0x1111);
      const spoofedSha = hexSha(0x9999);
      const orphanSha = hexSha(0xdead);

      const writeBlob = (sha: string) => {
        const dir = path.join(objectsDir, sha.slice(0, 2));
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, sha), `blob-${sha.slice(-4)}\n`, { mode: 0o400 });
      };
      writeBlob(keptSha);
      writeBlob(spoofedSha);
      writeBlob(orphanSha);

      // Build 5 surviving manifests × 6,000 entries = 30,000 records, including a symlink whose target starts with `F\t`
      for (let s = 0; s < 5; s += 1) {
        const snapId = `snap_175000000${s}_aaaa000${s}`;
        const envDir = path.join(grantRoot, snapId);
        fs.mkdirSync(path.join(envDir, 'data'), { recursive: true, mode: 0o700 });

        const chunks: Buffer[] = [Buffer.from('V1\t1750000000\t0\0', 'utf8')];
        // Include a symlink whose target looks like a fake `F\t` record referencing `spoofedSha`!
        chunks.push(
          Buffer.from(
            `L\t0777\tlink_spoof\0F\t1\t2\t10\t0644\t1\t0\t1\t0\t${spoofedSha}\tfake.txt\0`,
            'utf8',
          ),
        );
        for (let i = 0; i < 6_000; i += 1) {
          const sha = i === 0 ? keptSha : hexSha(0x100000 + s * 6_000 + i);
          chunks.push(
            Buffer.from(
              `F\t1\t${i + 10}\t128\t0644\t1750000000\t10\t1750000000\t10\t${sha}\tdir/f_${i}.txt\0`,
              'utf8',
            ),
          );
        }
        fs.writeFileSync(path.join(envDir, 'manifest.nul'), Buffer.concat(chunks), { mode: 0o600 });
      }

      // Direct unit check on extractManifestSha256SetAsync
      const directSet = new Set<string>();
      const extracted = await extractManifestSha256SetAsync(
        path.join(grantRoot, 'snap_1750000000_aaaa0000', 'manifest.nul'),
        directSet,
      );
      assert.equal(extracted, true);
      assert.equal(directSet.size, 6_000);
      assert.equal(directSet.has(keptSha), true);
      assert.equal(directSet.has(spoofedSha), false, 'Symlink target starting with F\\t MUST NOT pollute reachable set');

      // Measure max event-loop stall while running full GC sweep across all 5 × 6,000 = 30,000 manifest records
      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
        gcGraceMs: 0,
      });

      let maxStallMs = 0;
      let lastTick = performance.now();
      const probe = setInterval(() => {
        const now = performance.now();
        const stall = now - lastTick;
        if (stall > maxStallMs) maxStallMs = stall;
        lastTick = now;
      }, 2);

      try {
        await tm.flushPendingGc({ ignoreGracePeriod: true });
      } finally {
        clearInterval(probe);
        tm.dispose();
      }

      // Reachable blob survives; orphan & spoofed-only blobs are reclaimed!
      assert.equal(fs.existsSync(path.join(objectsDir, keptSha.slice(0, 2), keptSha)), true);
      assert.equal(fs.existsSync(path.join(objectsDir, orphanSha.slice(0, 2), orphanSha)), false);
      assert.equal(fs.existsSync(path.join(objectsDir, spoofedSha.slice(0, 2), spoofedSha)), false);
      assert.ok(
        maxStallMs < 35,
        `Expected async GC across 30,000 manifest records to avoid blocking event loop (observed maxStallMs=${maxStallMs.toFixed(2)}ms)`,
      );
    });
  });

  it('eliminates double full-tree scan in createSnapshot (0 SCAN calls; early-stopping threshold + existing CAS short-circuit)', async () => {
    await withTempTurboDir(async ({ tmpRoot, homeDir, snapsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'no-double-scan');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      for (let i = 0; i < 40; i += 1) {
        fs.writeFileSync(path.join(repoDir, 'src', `f_${i}.ts`), `export const v = ${i};\n`);
      }

      const logPath = path.join(tmpRoot, 'seal-calls.jsonl');
      const mockBin = path.join(tmpRoot, 'mock-cas-daemon');
      const mockScript = `#!${process.execPath}
import fs from 'node:fs';
if (process.argv[2] !== '--daemon') process.exit(2);
const logPath = ${JSON.stringify(logPath)};
let buf = Buffer.alloc(0);
function writeFrame(status, payloadBuf) {
  process.stdout.write(status + '\\t' + payloadBuf.length + '\\n');
  if (payloadBuf.length > 0) process.stdout.write(payloadBuf);
}
function tryConsume() {
  while (true) {
    const z1 = buf.indexOf(0);
    if (z1 === -1) return;
    const z2 = buf.indexOf(0, z1 + 1);
    if (z2 === -1) return;
    const cmd = buf.subarray(0, z1).toString('utf8');
    const argc = Number(buf.subarray(z1 + 1, z2).toString('utf8'));
    let pos = z2 + 1;
    const args = [];
    for (let i = 0; i < argc; i++) {
      const zn = buf.indexOf(0, pos);
      if (zn === -1) return;
      args.push(buf.subarray(pos, zn).toString('utf8'));
      pos = zn + 1;
    }
    buf = buf.subarray(pos);
    if (cmd === 'QUIT') process.exit(0);
    fs.appendFileSync(logPath, JSON.stringify({ cmd, args }) + '\\n');
    if (cmd === 'CAS_SEAL') {
      const outManifest = args[3];
      fs.writeFileSync(outManifest, 'V1\\t1750000000\\t0\\0', { mode: 0o600 });
      writeFrame('OK', Buffer.from('S\\t40\\t800\\t0\\t40\\tapfs_clonefile\\t1750000000\\t0\\0'));
    } else {
      writeFrame('ERR', Buffer.from('unexpected cmd ' + cmd));
    }
  }
}
process.stdin.on('data', (c) => { buf = Buffer.concat([buf, c]); tryConsume(); });
process.stdin.on('end', () => process.exit(0));
`;
      fs.writeFileSync(mockBin, mockScript, { mode: 0o700 });

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: mockBin,
        homeDir,
        casThreshold: 20, // 40 files > 20 -> auto picks cas_manifest via early-stopping counter!
      });
      try {
        const grant = makeGrant('g-nodouble', repoDir, 'NoDouble');
        const snap1 = await tm.createSnapshot(grant, 'first');
        assert.equal(isCasSnapshotPath(snap1.snapshotPath), true);
        assert.equal(fs.lstatSync(path.join(path.dirname(snap1.snapshotPath), 'meta.json')).mode & 0o777, 0o600);
        assert.equal(
          fs.lstatSync(path.join(snap1.snapshotPath, CAS_MANIFEST_MARKER_FILENAME)).mode & 0o777,
          0o600,
        );

        // Even if files are reduced below casThreshold, existing CAS grant stays CAS with 0 pre-scan!
        const snap2 = await tm.createSnapshot(grant, 'second');
        assert.equal(isCasSnapshotPath(snap2.snapshotPath), true);

        const calls = fs
          .readFileSync(logPath, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { cmd: string; args: string[] });
        assert.equal(calls.filter((c) => c.cmd === 'SCAN').length, 0, 'createSnapshot must NEVER invoke SCAN');
        assert.equal(calls.filter((c) => c.cmd === 'CAS_SEAL').length, 2);
        assert.equal(calls[0]!.args[2], '-', 'First CAS snapshot passes "-" as prevManifest');
        assert.ok(
          calls[1]!.args[2]!.endsWith('manifest.nul'),
          'Second CAS snapshot passes prior manifest.nul directly',
        );
      } finally {
        tm.dispose();
      }
    });
  });

  it('keeps event loop alive strictly during active daemon requests (no unsettled top-level await) and exits cleanly once idle without dispose()', async () => {
    await withTempTurboDir(async ({ tmpRoot }) => {
      // Mock daemon that delays response by 120ms so an unref'd handle would cause Node 24 exit code 13 (unsettled top-level await)
      const slowDaemonBin = path.join(tmpRoot, 'mock-slow-daemon');
      const slowDaemonScript = `#!${process.execPath}
if (process.argv[2] !== '--daemon') process.exit(2);
let buf = Buffer.alloc(0);
function writeFrame(status, payloadBuf) {
  process.stdout.write(status + '\\t' + payloadBuf.length + '\\n');
  if (payloadBuf.length > 0) process.stdout.write(payloadBuf);
}
function tryConsume() {
  while (true) {
    const z1 = buf.indexOf(0);
    if (z1 === -1) return;
    const z2 = buf.indexOf(0, z1 + 1);
    if (z2 === -1) return;
    const cmd = buf.subarray(0, z1).toString('utf8');
    const argc = Number(buf.subarray(z1 + 1, z2).toString('utf8'));
    let pos = z2 + 1;
    for (let i = 0; i < argc; i++) {
      const zn = buf.indexOf(0, pos);
      if (zn === -1) return;
      pos = zn + 1;
    }
    buf = buf.subarray(pos);
    if (cmd === 'QUIT') process.exit(0);
    setTimeout(() => {
      writeFrame('OK', Buffer.from('A\\tsettled_ok.txt\\0END\\0'));
    }, 120);
  }
}
process.stdin.on('data', (c) => { buf = Buffer.concat([buf, c]); tryConsume(); });
process.stdin.on('end', () => process.exit(0));
`;
      fs.writeFileSync(slowDaemonBin, slowDaemonScript, { mode: 0o700 });

      const hereDir = path.dirname(fileURLToPath(import.meta.url));
      const distModule = path.resolve(hereDir, '../dist/fast-fs-client.js');
      const srcModule = path.resolve(hereDir, '../src/fast-fs-client.ts');
      const useDist = fs.existsSync(distModule);
      const moduleUrl = pathToFileURL(useDist ? distModule : srcModule).href;

      const runnerScriptPath = path.join(tmpRoot, useDist ? 'standalone-check.mjs' : 'standalone-check.ts');
      fs.writeFileSync(
        runnerScriptPath,
        `import { FastFsClient } from ${JSON.stringify(moduleUrl)};
const client = new FastFsClient({ binaryPath: ${JSON.stringify(slowDaemonBin)}, timeoutMs: 5000 });
const diff = await client.diffAsync('/a', '/b');
process.stdout.write(JSON.stringify(diff));
// Intentionally omit client.dispose() to prove idle daemon handles are unref'd and process exits promptly!
`,
        'utf8',
      );

      const childArgs = useDist ? [runnerScriptPath] : [...process.execArgv, runnerScriptPath];
      const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFile(process.execPath, childArgs, { timeout: 5_000 }, (err, stdout, stderr) => {
          if (err) {
            reject(new Error(`Standalone child failed: ${err.message}\nstderr=${stderr}\nstdout=${stdout}`));
            return;
          }
          resolve({ stdout, stderr });
        });
      });

      const parsed = JSON.parse(result.stdout) as { added: string[] };
      assert.deepEqual(parsed.added, ['settled_ok.txt']);
      assert.equal(result.stderr.includes('unsettled top-level await'), false);
    });
  });

  it('Stage 5B P0-2: aborts CAS _objects/ GC (0 blobs deleted) when a protected manifest.nul fails with EIO or a seal is active', async () => {
    await withTempTurboDir(async ({ homeDir, snapsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'cas-eio-gc');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'kept.txt'), 'kept-v1', 'utf8');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
        defaultStorageMode: 'cas_manifest',
        maxSnapshotsPerGrant: 2,
        gcGraceMs: 1, // Ultra-short grace period to aggressively expose any GC bug
      });

      const grant = makeGrant('g-eio', repoDir, 'CasEio');
      try {
        const snapKeep = await tm.createSnapshot(grant, 'keep-v1');
        assert.equal(isCasSnapshotPath(snapKeep.snapshotPath), true);
        const keepManifestPath = path.resolve(path.dirname(snapKeep.snapshotPath), 'manifest.nul');

        // Mutate file across 3 more snapshots while protecting snapKeep so older snapshots get retired
        for (let i = 2; i <= 4; i += 1) {
          fs.writeFileSync(path.join(repoDir, 'kept.txt'), `version-${i}`, 'utf8');
          await new Promise((r) => setTimeout(r, 10));
          await tm.createSnapshot(grant, `v${i}`, {
            protectedSnapshotIds: [snapKeep.snapshotId],
          });
        }

        // Wait past short 1ms grace window
        await new Promise((r) => setTimeout(r, 15));

        // Inject first-open EIO specifically on snapKeep's manifest.nul right before GC sweep!
        const origOpen = fs.promises.open;
        let injectedEioCount = 0;
        (fs.promises as unknown as { open: typeof fs.promises.open }).open = (async (
          filePath: fs.PathLike,
          ...rest: unknown[]
        ) => {
          if (injectedEioCount === 0 && path.resolve(String(filePath)) === keepManifestPath) {
            injectedEioCount += 1;
            throw Object.assign(new Error('EIO: simulated transient disk error on manifest.nul'), {
              code: 'EIO',
            });
          }
          return await (origOpen as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(
            filePath,
            ...rest,
          );
        }) as typeof fs.promises.open;

        try {
          await tm.flushPendingGc({ ignoreGracePeriod: false });
        } finally {
          (fs.promises as unknown as { open: typeof fs.promises.open }).open = origOpen;
        }

        assert.equal(injectedEioCount, 1, 'Expected EIO fault to fire on protected manifest.nul');

        // Protected CAS snapshot blob MUST remain 100% intact and readable as 'kept-v1'!
        const resolved = resolveSnapshotFile(snapKeep.snapshotPath, 'kept.txt');
        assert.equal(resolved.kind, 'file', 'Protected CAS file MUST survive GC after manifest EIO');
        if (resolved.kind === 'file') {
          assert.equal(fs.readFileSync(resolved.absPath, 'utf8'), 'kept-v1');
        }

        // Subsequent clean GC sweep (with no EIO) succeeds while STILL preserving snapKeep's blob!
        await tm.flushPendingGc({ ignoreGracePeriod: true });
        const resolvedAfterCleanGc = resolveSnapshotFile(snapKeep.snapshotPath, 'kept.txt');
        assert.equal(resolvedAfterCleanGc.kind, 'file');
        if (resolvedAfterCleanGc.kind === 'file') {
          assert.equal(fs.readFileSync(resolvedAfterCleanGc.absPath, 'utf8'), 'kept-v1');
        }
      } finally {
        tm.dispose();
      }
    });
  });

  it('Stage 5B P1-3: materialized stat-index uses immutable dataPath as sole truth (zeros stat tuple on clone->index race) and restore plan runs asynchronously without blocking event loop', async () => {
    await withTempTurboDir(async ({ homeDir, snapsDir }) => {
      const repoDir = path.join(homeDir, 'Projects', 'mat-race');
      fs.mkdirSync(repoDir, { recursive: true });
      const docPath = path.join(repoDir, 'doc.txt');
      const stablePath = path.join(repoDir, 'stable.txt');
      fs.writeFileSync(docPath, 'draft A', 'utf8');
      fs.writeFileSync(stablePath, 'unchanged', 'utf8');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
      });

      const grant = makeGrant('g-mat-race', repoDir, 'MatRace');
      try {
        // Inject equal-length concurrent overwrite (`draft A` -> `draft B`) right between clone and stat-index!
        const snap = await tm.createSnapshot(grant, 'mat-v1', {
          storageMode: 'materialized',
          afterCloneBeforeIndexHook: () => {
            fs.writeFileSync(docPath, 'draft B', 'utf8');
          },
        });

        // 1. Immutable snapshot dataPath holds `draft A`
        const snapDoc = resolveSnapshotFile(snap.snapshotPath, 'doc.txt');
        assert.equal(snapDoc.kind, 'file');
        if (snapDoc.kind === 'file') {
          assert.equal(fs.readFileSync(snapDoc.absPath, 'utf8'), 'draft A');
        }

        // 2. stat-index.nul recorded zeroed stat tuple for drifted `doc.txt` and real tuple for `stable.txt`
        const statIndex = readManifestV1File(path.join(path.dirname(snap.snapshotPath), 'stat-index.nul'));
        assert.ok(statIndex);
        const docIdx = statIndex!.entries.get('doc.txt');
        assert.equal(docIdx?.kind, 'file');
        if (docIdx?.kind === 'file') {
          assert.equal(docIdx.dev, 0n);
          assert.equal(docIdx.ino, 0n);
          assert.equal(docIdx.mtimeSec, 0n);
          assert.equal(docIdx.ctimeSec, 0n);
        }
        const stableIdx = statIndex!.entries.get('stable.txt');
        assert.equal(stableIdx?.kind, 'file');
        if (stableIdx?.kind === 'file') {
          assert.ok(stableIdx.ino !== 0n, 'Unchanged file should retain fast stat acceleration tuple');
        }

        // 3. BOTH fast previewDiffAsync AND diffPathsAsync MUST immediately report `modified: ['doc.txt']`!
        const fastDiff = await tm.previewDiffAsync(repoDir, snap.snapshotPath, { mode: 'fast' });
        assert.deepEqual(fastDiff.modified, ['doc.txt']);
        const pathPatch = await tm.diffPathsAsync(repoDir, snap.snapshotPath, ['doc.txt', 'stable.txt']);
        assert.deepEqual(pathPatch.modified, ['doc.txt']);
        assert.deepEqual(pathPatch.unchanged, ['stable.txt']);

        // 4. Async restore plan restores `draft A` cleanly and verifies 0 diff
        const restored = await tm.restoreSnapshot(grant, snap.snapshotId);
        assert.equal(restored.verified, true);
        assert.equal(fs.readFileSync(docPath, 'utf8'), 'draft A');

        // 5. Async restore plan on larger CAS folder avoids long main-thread freeze
        const bigDir = path.join(homeDir, 'Projects', 'big-restore-async');
        fs.mkdirSync(path.join(bigDir, 'src'), { recursive: true });
        for (let i = 0; i < 400; i += 1) {
          fs.writeFileSync(path.join(bigDir, 'src', `f_${i}.ts`), `export const x = ${i};\n`);
        }
        const bigGrant = makeGrant('g-big-async', bigDir, 'BigAsync');
        const bigSnap = await tm.createSnapshot(bigGrant, 'big-v1', { storageMode: 'cas_manifest' });
        fs.writeFileSync(path.join(bigDir, 'src', 'f_0.ts'), 'export const x = 999;\n');
        fs.writeFileSync(path.join(bigDir, 'src', 'extra.ts'), 'export const extra = 1;\n');

        let maxStall = 0;
        let last = performance.now();
        const timer = setInterval(() => {
          const now = performance.now();
          const gap = now - last;
          if (gap > maxStall) maxStall = gap;
          last = now;
        }, 2);
        try {
          const bigRestored = await tm.restoreSnapshot(bigGrant, bigSnap.snapshotId);
          assert.equal(bigRestored.verified, true);
          assert.equal(fs.readFileSync(path.join(bigDir, 'src', 'f_0.ts'), 'utf8'), 'export const x = 0;\n');
          assert.equal(fs.existsSync(path.join(bigDir, 'src', 'extra.ts')), false);
        } finally {
          clearInterval(timer);
        }
        assert.ok(
          maxStall < 80,
          `Expected async restore plan not to stall event loop (observed maxStall=${maxStall.toFixed(2)}ms)`,
        );
      } finally {
        tm.dispose();
      }
    });
  });
});
