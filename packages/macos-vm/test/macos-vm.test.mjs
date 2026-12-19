import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const cloneBin = path.join(pkgRoot, 'bin', 'batonpass-clone');
const vmhostBin = path.join(pkgRoot, 'bin', 'batonpass-vmhost');
const entitlementsPath = path.join(pkgRoot, 'entitlements.plist');
const setupCliPath = path.join(pkgRoot, 'scripts', 'vm-setup-cli.mjs');

const isDarwinArm64 = process.platform === 'darwin' && process.arch === 'arm64';

test('entitlements.plist is valid XML plist enabling com.apple.security.virtualization', () => {
  const xml = fs.readFileSync(entitlementsPath, 'utf8');
  assert.match(xml, /<key>com\.apple\.security\.virtualization<\/key>\s*<true\s*\/>/);
  if (process.platform === 'darwin') {
    execFileSync('plutil', ['-lint', entitlementsPath], { stdio: 'pipe' });
  }
});

test('batonpass-clone performs real APFS clonefile(2) CoW clone with CLONE_NOFOLLOW and strict error handling', { skip: !isDarwinArm64 }, () => {
  assert.ok(fs.existsSync(cloneBin), `Expected compiled binary at ${cloneBin}`);

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-clone-test-'));
  try {
    const srcDir = path.join(tmpBase, 'src');
    const dstDir = path.join(tmpBase, 'dst');
    fs.mkdirSync(path.join(srcDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'hello.txt'), 'original-content', 'utf8');
    fs.writeFileSync(path.join(srcDir, 'nested', 'data.bin'), Buffer.from([1, 2, 3, 4, 5]));
    fs.symlinkSync('/etc/hosts', path.join(srcDir, 'internal-link'));

    // 1. Successful APFS clone
    execFileSync(cloneBin, [srcDir, dstDir], { stdio: 'pipe' });
    assert.equal(fs.readFileSync(path.join(dstDir, 'hello.txt'), 'utf8'), 'original-content');
    assert.deepEqual(fs.readFileSync(path.join(dstDir, 'nested', 'data.bin')), Buffer.from([1, 2, 3, 4, 5]));

    // Internal symlink MUST remain a symlink (CLONE_NOFOLLOW), never dereferenced
    const linkSt = fs.lstatSync(path.join(dstDir, 'internal-link'));
    assert.equal(linkSt.isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(dstDir, 'internal-link')), '/etc/hosts');

    // True CoW independence: mutating dst does NOT affect src
    fs.writeFileSync(path.join(dstDir, 'hello.txt'), 'mutated-in-clone', 'utf8');
    assert.equal(fs.readFileSync(path.join(srcDir, 'hello.txt'), 'utf8'), 'original-content');

    // 2. Refuses overwriting existing destination (EEXIST)
    const existRes = spawnSync(cloneBin, [srcDir, dstDir], { encoding: 'utf8' });
    assert.notEqual(existRes.status, 0);
    assert.match(existRes.stderr, /exists/i);

    // 3. Refuses top-level symlink source
    const topSym = path.join(tmpBase, 'top-sym');
    fs.symlinkSync(srcDir, topSym);
    const symRes = spawnSync(cloneBin, [topSym, path.join(tmpBase, 'dst2')], { encoding: 'utf8' });
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stderr, /symlink/i);

    // 4. Refuses wrong argument count
    const badArgs = spawnSync(cloneBin, [srcDir], { encoding: 'utf8' });
    assert.notEqual(badArgs.status, 0);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('batonpass-vmhost preflight outputs valid VmHostProfile JSON with APFS volumes', { skip: !isDarwinArm64 }, () => {
  assert.ok(fs.existsSync(vmhostBin), `Expected compiled binary at ${vmhostBin}`);

  const out = execFileSync(vmhostBin, ['preflight'], { encoding: 'utf8' }).trim();
  const lines = out.split('\n');
  assert.equal(lines.length, 1, 'preflight must emit a single JSON line on stdout');

  const payload = JSON.parse(lines[0]);
  assert.equal(payload.ok, true);
  assert.equal(payload.profile.arch, 'arm64');
  assert.match(payload.profile.osVersion, /^\d+\.\d+\.\d+$/);
  assert.ok(payload.profile.cpuCores >= 1);
  assert.ok(payload.profile.memoryBytes >= 4 * 1024 ** 3);
  assert.ok(payload.profile.freeDiskBytes > 0);
  assert.equal(payload.profile.virtualizationSupported, true);
  assert.equal(payload.profile.swiftAvailable, true);
  assert.ok(Array.isArray(payload.profile.volumes) && payload.profile.volumes.length >= 1);
  const rootVol = payload.profile.volumes.find((v) => v.path === '/');
  assert.ok(rootVol, 'Root volume "/" must be present in volumes list');
  assert.equal(rootVol.isApfs, true);
});

test('batonpass-vmhost enforces BATONPASS_VM_TOKEN env-only auth and Swift-side HostFolderPolicy redlines', { skip: !isDarwinArm64 }, () => {
  // 1. Refuse --token CLI flag (prevents ps argv secret leak)
  const cliTokRes = spawnSync(
    vmhostBin,
    ['run', '--vm-dir', '/tmp/x', '--control-sock', '/tmp/x.sock', '--token', 'secret'],
    { encoding: 'utf8' },
  );
  assert.notEqual(cliTokRes.status, 0);
  assert.match(cliTokRes.stdout + cliTokRes.stderr, /BATONPASS_VM_TOKEN/);

  // 2. Refuse run without BATONPASS_VM_TOKEN env var
  const noTokEnv = { ...process.env };
  delete noTokEnv.BATONPASS_VM_TOKEN;
  const noTokRes = spawnSync(
    vmhostBin,
    ['run', '--vm-dir', '/tmp/x', '--control-sock', '/tmp/x.sock'],
    { encoding: 'utf8', env: noTokEnv },
  );
  assert.notEqual(noTokRes.status, 0);
  assert.match(noTokRes.stdout + noTokRes.stderr, /BATONPASS_VM_TOKEN/);

  // 3. Swift-side HostFolderPolicy redlines (exact, system, case-insensitive, $HOME, sensitive ancestors/subtrees, symlink escape)
  const home = os.homedir();
  const forbiddenPaths = [
    '/',
    '/System',
    '/SYSTEM',
    '/Library',
    '/Applications',
    '/private',
    '/etc',
    '/var',
    '/usr',
    '/Volumes',
    '/Users',
    home,
  ];
  // Add existing sensitive directories & ancestors under $HOME
  for (const rel of ['Library', 'Library/Keychains', 'Library/Application Support', '.ssh', '.batonpass']) {
    const full = path.join(home, rel);
    if (fs.existsSync(full)) {
      forbiddenPaths.push(full);
    }
  }
  for (const p of forbiddenPaths) {
    const res = spawnSync(vmhostBin, ['check-folder', p], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `Swift HostFolderPolicy MUST reject forbidden path "${p}"`);
  }

  // Symlink escape inside an allowed workspace directory pointing to /etc MUST be rejected!
  const escapeLink = path.join(pkgRoot, `.test-escape-link-${process.pid}`);
  try {
    fs.symlinkSync('/etc', escapeLink);
    const escRes = spawnSync(vmhostBin, ['check-folder', escapeLink], { encoding: 'utf8' });
    assert.notEqual(escRes.status, 0, 'Swift HostFolderPolicy MUST reject symlink escaping to /etc');
  } finally {
    try { fs.unlinkSync(escapeLink); } catch {}
  }

  // Symlink leaf pointing even to an ALLOWED non-sensitive directory MUST be rejected via lstat before realpath (#116 #1)
  const benignDir = path.join(pkgRoot, 'Sources', 'batonpass-clone');
  const benignLink = path.join(pkgRoot, `.test-benign-link-${process.pid}`);
  try {
    fs.symlinkSync(benignDir, benignLink);
    const linkRes = spawnSync(vmhostBin, ['check-folder', benignLink], { encoding: 'utf8' });
    assert.notEqual(linkRes.status, 0, 'Swift HostFolderPolicy MUST reject symlink even to allowed folder');
    assert.match(linkRes.stdout + linkRes.stderr, /symlink/i);
  } finally {
    try { fs.unlinkSync(benignLink); } catch {}
  }

  // Benign user workspace directory MUST be allowed and canonicalized
  const okRes = spawnSync(vmhostBin, ['check-folder', benignDir], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `Expected benign dir allowed, got stderr=${okRes.stderr} stdout=${okRes.stdout}`);
  const okJson = JSON.parse(okRes.stdout.trim());
  assert.equal(okJson.ok, true);
  assert.equal(okJson.canonicalPath, fs.realpathSync(benignDir));
});

test('batonpass-vmhost rejects symlink/non-.ipsw local --ipsw and symlink vm-config.json (#116 #1-2)', { skip: !isDarwinArm64 }, () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vmhost-sec-'));
  try {
    const vmDir = path.join(tmpBase, 'vm');
    fs.mkdirSync(vmDir, { mode: 0o700 });

    // 1. Refuse --disk-gb outside 24..512 range (#130)
    const badExt = path.join(tmpBase, 'not-an-image.bin');
    fs.writeFileSync(badExt, 'dummy', 'utf8');
    for (const outOfRange of ['23', '513', '0']) {
      const rangeRes = spawnSync(
        vmhostBin,
        ['install', '--vm-dir', vmDir, '--cpu', '2', '--memory-mb', '4096', '--disk-gb', outOfRange, '--ipsw', badExt],
        { encoding: 'utf8' },
      );
      assert.notEqual(rangeRes.status, 0, `--disk-gb ${outOfRange} MUST be rejected`);
      assert.match(rangeRes.stdout + rangeRes.stderr, /24\.\.512/);
    }

    // 2. Accept boundary --disk-gb 24 and 512 (reaches local --ipsw extension check cleanly, zero network/install)
    for (const validGb of ['24', '32', '512']) {
      const extRes = spawnSync(
        vmhostBin,
        ['install', '--vm-dir', vmDir, '--cpu', '2', '--memory-mb', '4096', '--disk-gb', validGb, '--ipsw', badExt],
        { encoding: 'utf8' },
      );
      assert.notEqual(extRes.status, 0);
      assert.match(extRes.stdout + extRes.stderr, /\.ipsw/i, `--disk-gb ${validGb} should pass disk range check`);
    }

    // 3. Refuse symlink .ipsw in local --ipsw
    const realIpsw = path.join(tmpBase, 'real.ipsw');
    const symIpsw = path.join(tmpBase, 'link.ipsw');
    fs.writeFileSync(realIpsw, 'dummy', 'utf8');
    fs.symlinkSync(realIpsw, symIpsw);
    const symRes = spawnSync(
      vmhostBin,
      ['install', '--vm-dir', vmDir, '--cpu', '2', '--memory-mb', '4096', '--disk-gb', '48', '--ipsw', symIpsw],
      { encoding: 'utf8' },
    );
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stdout + symRes.stderr, /symlink/i);

    // 3. Refuse symlink vm-config.json in `run` (O_NOFOLLOW)
    const realCfg = path.join(tmpBase, 'real-config.json');
    fs.writeFileSync(realCfg, '{}', { mode: 0o600 });
    fs.symlinkSync(realCfg, path.join(vmDir, 'vm-config.json'));
    const runRes = spawnSync(
      vmhostBin,
      ['run', '--vm-dir', vmDir, '--control-sock', path.join(tmpBase, 'ctl.sock')],
      { encoding: 'utf8', env: { ...process.env, BATONPASS_VM_TOKEN: 'test-token-value' } },
    );
    assert.notEqual(runRes.status, 0);
    assert.match(runRes.stdout + runRes.stderr, /symlink/i);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('vm-setup-cli dry-run (--no-fetch --json) computes adaptive VmAutoPlan without downloading IPSW', { skip: !isDarwinArm64 }, () => {
  const out = execFileSync(process.execPath, [setupCliPath, '--no-fetch', '--json'], {
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.preflight.ok, true);
  assert.ok(parsed.plan.cpuCount >= 2);
  assert.ok(parsed.plan.memoryBytes >= 4 * 1024 ** 3);
  assert.ok(parsed.plan.diskSizeBytes >= 48 * 1024 ** 3);
  assert.equal(typeof parsed.vmDir, 'string');
  assert.ok(parsed.vmDir.length > 0);
});
