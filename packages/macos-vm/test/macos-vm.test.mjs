import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GUEST_CERT_FILENAME,
  buildInstallGuestAgentScript,
  buildMacosVmBinaries,
  parseCli,
} from '../scripts/build-vmhost.mjs';
import {
  DEFAULT_CODESIGN_IDENTITY,
  buildCodeSignOpenSslConfig,
  extractMatchingCertPem,
  parseCodeSignIdentities,
  parseSetupCli,
  resolveSigningIdentity,
  validateCommonName,
  validatePublicCertPem,
  verifyImportedIdentitySha1,
} from '../scripts/setup-codesign.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const cloneBin = process.env.BATONPASS_CLONE_BIN
  ? path.resolve(process.env.BATONPASS_CLONE_BIN)
  : path.join(pkgRoot, 'bin', 'batonpass-clone');
const vmhostBin = process.env.BATONPASS_VMHOST_BIN
  ? path.resolve(process.env.BATONPASS_VMHOST_BIN)
  : path.join(pkgRoot, 'bin', 'batonpass-vmhost');
const guestToolsDir = process.env.BATONPASS_GUEST_TOOLS_DIR
  ? path.resolve(process.env.BATONPASS_GUEST_TOOLS_DIR)
  : path.join(path.dirname(vmhostBin), 'guest-tools');
const guestAgentBin = process.env.BATONPASS_GUEST_AGENT_BIN
  ? path.resolve(process.env.BATONPASS_GUEST_AGENT_BIN)
  : path.join(guestToolsDir, 'batonpass-guest-agent');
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

test('build-vmhost.mjs --out-dir flag parses safely and rejects symlink output directories (#134)', () => {
  const defaultParsed = parseCli([]);
  assert.equal(defaultParsed.sign, true);
  assert.equal(defaultParsed.force, false);
  assert.equal(defaultParsed.outDir, path.join(pkgRoot, 'bin'));

  const spaceParsed = parseCli(['--force', '--no-sign', '--out-dir', '/tmp/bp-custom-out']);
  assert.equal(spaceParsed.force, true);
  assert.equal(spaceParsed.sign, false);
  assert.equal(spaceParsed.outDir, path.resolve('/tmp/bp-custom-out'));

  const eqParsed = parseCli(['--out-dir=/tmp/bp-custom-eq']);
  assert.equal(eqParsed.outDir, path.resolve('/tmp/bp-custom-eq'));

  assert.throws(() => parseCli(['--out-dir']), /--out-dir requires/);
  assert.throws(() => parseCli(['--out-dir', '--force']), /--out-dir requires/);
  assert.throws(() => parseCli(['--out-dir=']), /--out-dir requires/);

  if (isDarwinArm64) {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-outdir-sec-'));
    try {
      const realDir = path.join(tmpBase, 'real');
      const symDir = path.join(tmpBase, 'sym');
      fs.mkdirSync(realDir, { mode: 0o700 });
      fs.symlinkSync(realDir, symDir);
      assert.throws(
        () => buildMacosVmBinaries({ outDir: symDir, sign: false, force: false }),
        /symlink/i,
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }
});

test('native VM HUD topbar & UDS RPC contracts (vm.set_hud_info, vm.set_pin, ui_action:open_studio) + entitlements (#134)', { skip: !isDarwinArm64 }, () => {
  const glassSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const ctlSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'ControlServer.swift'), 'utf8');

  // Non-activating HUD topbar invariants
  assert.match(glassSrc, /fullHudHeight:\s*CGFloat\s*=\s*36/);
  assert.match(glassSrc, /miniHudHeight:\s*CGFloat\s*=\s*28/);
  assert.match(glassSrc, /refusesFirstResponder\s*=\s*true/);
  assert.match(glassSrc, /override var acceptsFirstResponder:\s*Bool\s*\{\s*false\s*\}/);
  assert.match(glassSrc, /\.nonactivatingPanel/);
  assert.match(glassSrc, /vmViewportContainer\.topAnchor\.constraint\(equalTo:\s*hudBar\.bottomAnchor\)/);
  assert.match(glassSrc, /performDrag\(with:\s*event\)/);

  // RPC + stdout NDJSON event contracts & HUD/RPC transition mutual exclusion (#134, #140, #154, #164)
  assert.match(runnerSrc, /case\s+"vm\.set_hud_info":/);
  assert.match(runnerSrc, /case\s+"vm\.set_pin":/);
  assert.match(runnerSrc, /case\s+"vm\.set_dock_frame":/);
  assert.match(runnerSrc, /case\s+"vm\.set_human_control":/);
  assert.match(runnerSrc, /"event":\s*"ui_action"/);
  assert.match(runnerSrc, /"action":\s*"open_studio"/);
  assert.match(runnerSrc, /"action":\s*"redock"/);
  assert.match(runnerSrc, /"action":\s*"expand_from_mini"/);
  assert.match(runnerSrc, /"docked":\s*isDocked/);
  assert.match(runnerSrc, /"humanControl":\s*isHumanControl/);
  const mutexGuards = runnerSrc.match(/!self\.shuttingDown\s*&&\s*!self\.suspendInFlight\s*&&\s*!self\.pauseToggleInFlight/g) ?? [];
  assert.ok(mutexGuards.length >= 3, `Expected unified transition mutex guard in pause/resume/suspend, found ${mutexGuards.length}`);
  assert.match(ctlSrc, /CFBooleanGetTypeID\(\)/);
  assert.match(ctlSrc, /parseJsonFiniteDouble/);

  // Docked viewport coordinate transform, level hierarchy, borderless chrome, redock & human takeover HUD (#154, #164)
  assert.match(glassSrc, /electronDipToCocoaRect/);
  assert.match(glassSrc, /NSWindow\.Level\.floating\.rawValue \+ 1/);
  assert.match(glassSrc, /minDockWidth:\s*Double\s*=\s*160/);
  assert.match(glassSrc, /minDockHeight:\s*Double\s*=\s*120/);
  assert.match(glassSrc, /panel\.styleMask\s*=\s*\[\.nonactivatingPanel,\s*\.borderless\]/);
  assert.match(glassSrc, /panel\.hasShadow\s*=\s*false/);
  assert.match(glassSrc, /↙ 贴回主窗/);
  assert.match(glassSrc, /onHudAction\(\.expandFromMini\)/);
  assert.match(glassSrc, /○ 人类接管/);
  assert.match(glassSrc, /● 运行中/);
  assert.match(glassSrc, /capturesSystemKeys\s*=\s*true/);
  assert.match(glassSrc, /capturesSystemKeys\s*=\s*false/);
  assert.match(glassSrc, /makeFirstResponder\(self\.vmView\)/);
  assert.match(glassSrc, /resignKey\(\)/);

  // Target vmhost binary must carry com.apple.security.virtualization entitlement
  const entOut = execFileSync('codesign', ['-d', '--entitlements', '-', vmhostBin], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(entOut, /com\.apple\.security\.virtualization/);
});

test('VSOCK host bridge, read-only BatonPass Tools share, and native batonpass-guest-agent contracts + execution (#181)', { skip: !isDarwinArm64 }, () => {
  // 1. Host VSOCK bridge + read-only BatonPass Tools mount + --tools-dir symlink rejection
  const vsockSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VsockBridge.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'main.swift'), 'utf8');

  assert.match(vsockSrc, /defaultPort:\s*UInt32\s*=\s*52910/);
  assert.match(vsockSrc, /maxFrameBytes:\s*Int\s*=\s*12\s*\*\s*1024\s*\*\s*1024/);
  assert.match(vsockSrc, /"event":\s*"guest_agent"/);
  assert.match(vsockSrc, /"guest\.observe"/);
  assert.match(vsockSrc, /"guest\.act"/);
  assert.match(vsockSrc, /"guest\.exec"/);
  assert.match(vsockSrc, /"guest\.set_clipboard"/);
  assert.match(runnerSrc, /VZVirtioSocketDeviceConfiguration\(\)/);
  assert.match(runnerSrc, /case\s+"vm\.guest_rpc":/);
  assert.match(runnerSrc, /map\["BatonPass Tools"\]\s*=\s*VZSharedDirectory\([\s\S]*?readOnly:\s*true/);
  assert.match(mainSrc, /"--tools-dir"/);
  assert.match(mainSrc, /Refusing symlink --tools-dir/);

  // Real binary CLI test: batonpass-vmhost run refuses symlink --tools-dir
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-toolsdir-sec-'));
  try {
    const vmDir = path.join(tmpBase, 'vm');
    const realTools = path.join(tmpBase, 'real-tools');
    const symTools = path.join(tmpBase, 'sym-tools');
    fs.mkdirSync(vmDir, { mode: 0o700 });
    fs.mkdirSync(realTools, { mode: 0o755 });
    fs.symlinkSync(realTools, symTools);
    const symRes = spawnSync(
      vmhostBin,
      ['run', '--vm-dir', vmDir, '--control-sock', path.join(tmpBase, 'ctl.sock'), '--tools-dir', symTools],
      { encoding: 'utf8', env: { ...process.env, BATONPASS_VM_TOKEN: 'test-token-value' } },
    );
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stdout + symRes.stderr, /symlink/i);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  // 2. Guest Agent source invariants (AF_VSOCK, AXSecureTextField redaction, Unicode CGEvent, pgid kill, 64 KiB cap)
  const guestVsockSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'VsockClient.swift'), 'utf8');
  const guestScreenSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'ScreenAndAx.swift'), 'utf8');
  const guestInputSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'InputDriver.swift'), 'utf8');
  const guestShellSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'ShellRunner.swift'), 'utf8');
  const guestClipSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'ClipboardBridge.swift'), 'utf8');

  assert.match(vsockSrc, /SO_SNDTIMEO/);
  assert.match(vsockSrc, /closeHandleOnWriteQueue/);
  assert.match(guestVsockSrc, /socket\(AF_VSOCK,\s*SOCK_STREAM,\s*0\)/);
  assert.match(guestVsockSrc, /SO_SNDTIMEO/);
  assert.match(guestVsockSrc, /closeSocketOnWriteQueue/);
  assert.match(guestVsockSrc, /hostCid:\s*UInt32\s*=\s*2/);
  assert.match(guestVsockSrc, /defaultPort:\s*UInt32\s*=\s*52910/);
  assert.match(guestScreenSrc, /AXSecureTextField/);
  assert.match(guestScreenSrc, /kAXTitleUIElementAttribute/);
  assert.match(guestScreenSrc, /kAXHelpAttribute/);
  assert.match(guestScreenSrc, /SCScreenshotManager\.captureImage/);
  assert.match(guestScreenSrc, /SCREEN_RECORDING_DENIED/);
  assert.match(guestScreenSrc, /ACCESSIBILITY_DENIED/);
  assert.match(guestInputSrc, /keyboardSetUnicodeString/);
  assert.match(guestInputSrc, /if rawKey == " "/);
  assert.match(guestShellSrc, /POSIX_SPAWN_SETPGROUP/);
  assert.match(guestShellSrc, /LockedCappedBuffer/);
  assert.match(guestShellSrc, /kill\(-childPid,\s*SIGKILL\)/);
  assert.match(guestShellSrc, /maxOutputBytes\s*=\s*64\s*\*\s*1024/);
  assert.match(guestClipSrc, /NSPasteboard\.general/);

  // 3. Real compiled guest-tools artifacts & executable verification
  assert.ok(fs.existsSync(guestAgentBin), `Expected compiled guest agent at ${guestAgentBin}`);
  const verOut = execFileSync(guestAgentBin, ['--version'], { encoding: 'utf8' }).trim();
  assert.match(verOut, /^batonpass-guest-agent\s+\d+\.\d+\.\d+$/);

  const permOut = execFileSync(guestAgentBin, ['--check-permissions'], { encoding: 'utf8' }).trim();
  const permJson = JSON.parse(permOut);
  assert.equal(typeof permJson.accessibility, 'boolean');
  assert.equal(typeof permJson.screenRecording, 'boolean');
  assert.ok(permJson.displaySize && permJson.displaySize.width > 0 && permJson.displaySize.height > 0);

  const signInfo = spawnSync('codesign', ['-dv', guestAgentBin], { encoding: 'utf8' });
  assert.equal(signInfo.status, 0, `codesign -dv failed: ${signInfo.stderr}`);
  assert.match(signInfo.stderr + signInfo.stdout, /Identifier=dev\.batonpass\.guest-agent/);

  const installerScript = path.join(guestToolsDir, 'Install BatonPass Agent.command');
  const readmeFile = path.join(guestToolsDir, 'README.txt');
  assert.ok(fs.existsSync(installerScript), `Expected installer script at ${installerScript}`);
  assert.ok(fs.existsSync(readmeFile), `Expected README at ${readmeFile}`);
  const instMode = fs.statSync(installerScript).mode & 0o111;
  assert.ok(instMode !== 0, 'Install BatonPass Agent.command must be executable');
  // Validate zsh syntax of generated double-click installer script
  execFileSync('/bin/zsh', ['-n', installerScript], { stdio: 'pipe' });
  const instBody = fs.readFileSync(installerScript, 'utf8');
  assert.match(instBody, /dev\.batonpass\.guest-agent\.plist/);
  assert.match(instBody, /Privacy_Accessibility/);
  assert.match(instBody, /Privacy_ScreenCapture/);
});

test('AgentOverlayView, direct click-through-glass takeover, vm.agent_overlay validation, and smooth guest pointer (#199)', { skip: !isDarwinArm64 }, () => {
  const overlaySrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'AgentOverlayView.swift'), 'utf8');
  const glassSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const inputSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'InputDriver.swift'), 'utf8');

  // 1. Host transparent click-through AgentOverlayView invariants
  assert.match(overlaySrc, /override var isFlipped:\s*Bool\s*\{\s*true\s*\}/);
  assert.match(overlaySrc, /override func hitTest\(_ point:\s*NSPoint\)\s*->\s*NSView\?\s*\{\s*nil\s*\}/);
  assert.match(overlaySrc, /override var acceptsFirstResponder:\s*Bool\s*\{\s*false\s*\}/);
  assert.match(overlaySrc, /#38bdf8/);
  assert.match(overlaySrc, /cursorSlideDuration:\s*CFTimeInterval\s*=\s*0\.16/);
  assert.match(overlaySrc, /inactivityFadeSeconds:\s*TimeInterval\s*=\s*6\.0/);
  assert.match(overlaySrc, /lineDashPattern\s*=\s*\[5,\s*4\]/);
  assert.match(overlaySrc, /doublePulse/);
  assert.match(overlaySrc, /setCompactMini/);
  assert.match(overlaySrc, /clearImmediate/);

  // 2. Direct click-through-glass takeover in GlassPanel.swift (zero lost first click + HUD bar protection)
  assert.match(glassSrc, /override func sendEvent\(_ event:\s*NSEvent\)/);
  assert.match(glassSrc, /case \.leftMouseDown,\s*\.rightMouseDown,\s*\.scrollWheel:/);
  assert.match(glassSrc, /event\.momentumPhase\.isEmpty/);
  assert.match(glassSrc, /hudBar\.bounds\.contains\(hudPt\)/);
  assert.match(glassSrc, /vmView\.bounds\.contains\(vmPt\)/);
  assert.match(glassSrc, /overlayView\.clearImmediate\(\)/);
  assert.match(glassSrc, /onHudAction\(\.humanTakeoverInput\(trigger\)\)/);
  assert.match(glassSrc, /func applyAgentOverlay\(_ update:\s*AgentOverlayUpdate\)/);
  assert.match(glassSrc, /self\.isHumanControl\s*\|\|\s*!currentlyVisible\s*\|\|\s*self\.vmState\s*!=\s*"running"/);

  // 3. VmRunner UDS RPC vm.agent_overlay + human_takeover_input event + privacy suppression
  assert.match(runnerSrc, /"action":\s*"human_takeover_input"/);
  assert.match(runnerSrc, /"trigger":\s*trigger/);
  assert.match(runnerSrc, /case\s+"vm\.agent_overlay":/);
  assert.match(runnerSrc, /"human_control_active"/);
  assert.match(runnerSrc, /clearAgentOverlayAsync\(\)/);

  // 4. Guest InputDriver smooth ~6-step / ~90ms pointer glide with persistent cursor tracking
  assert.match(inputSrc, /smoothGlideSteps\s*=\s*6/);
  assert.match(inputSrc, /smoothGlideDurationSec:\s*Double\s*=\s*0\.09/);
  assert.match(inputSrc, /lastCursorPoint:\s*CGPoint\?/);
  assert.match(inputSrc, /smoothMovePointer\(to:/);

  // 5. Real compiled binary validation for vm.agent_overlay payload rules via `check-overlay`
  const validPayload = JSON.stringify({
    visible: true,
    clear: false,
    nx: 0.52,
    ny: 0.34,
    fromNx: 0.2,
    fromNy: 0.2,
    pulse: true,
    doublePulse: false,
    kind: 'drag',
    badge: 'Agent · 点击 (536, 228)\nnewline',
    activity: [
      { status: 'done', text: '观察虚拟桌面' },
      { status: 'active', text: '拖拽窗口' },
    ],
  });
  const okRes = spawnSync(vmhostBin, ['check-overlay', validPayload], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `Expected valid overlay accepted: ${okRes.stdout} ${okRes.stderr}`);
  const okJson = JSON.parse(okRes.stdout.trim());
  assert.equal(okJson.ok, true);
  assert.equal(okJson.visible, true);
  assert.equal(okJson.kind, 'drag');
  assert.equal(okJson.activityCount, 2);
  assert.equal(okJson.badge, 'Agent · 点击 (536, 228) newline');

  // Clear payload works cleanly
  const clearRes = spawnSync(vmhostBin, ['check-overlay', JSON.stringify({ visible: false, clear: true })], { encoding: 'utf8' });
  assert.equal(clearRes.status, 0);
  const clearJson = JSON.parse(clearRes.stdout.trim());
  assert.equal(clearJson.clear, true);
  assert.equal(clearJson.visible, false);

  // Reject invalid payloads strictly
  const invalidPayloads = [
    { nx: 1.05, ny: 0.5 }, // out of range > 1
    { nx: -0.01, ny: 0.5 }, // out of range < 0
    { nx: 0.5 }, // missing ny
    { fromNx: 0.2 }, // missing fromNy
    { clear: 1 }, // non-bool integer
    { visible: 'true' }, // non-bool string
    { pulse: 1 }, // non-bool integer
    { kind: 'arbitrary_shell' }, // non-whitelisted kind
    { badge: 'x'.repeat(121) }, // exceeds 120 char cap
    { activity: Array.from({ length: 6 }, (_, i) => ({ status: 'done', text: `step ${i}` })) }, // exceeds 5 items
    { activity: [{ status: 'unknown', text: 'bad status' }] }, // bad status enum
    { activity: [{ status: 'active', text: 'a'.repeat(121) }] }, // activity text > 120 chars
  ];
  for (const bad of invalidPayloads) {
    const res = spawnSync(vmhostBin, ['check-overlay', JSON.stringify(bad)], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `Expected invalid overlay payload rejected: ${JSON.stringify(bad)}`);
  }
});

test('Wave 1: guest.probe_point, focused/textSnapshot, Hover-Brake, Spotlight, Ghost Preview, and 1:1 Focus Loupe (#211)', { skip: !isDarwinArm64 }, () => {
  const overlaySrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'AgentOverlayView.swift'), 'utf8');
  const glassSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const vsockSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VsockBridge.swift'), 'utf8');
  const guestScreenSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'ScreenAndAx.swift'), 'utf8');
  const guestMainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'main.swift'), 'utf8');

  // 1. Guest Agent: guest.probe_point + focusedElement + textSnapshot + strict password redaction
  assert.match(vsockSrc, /"guest\.probe_point"/);
  assert.match(guestMainSrc, /case\s+"guest\.probe_point":/);
  assert.match(guestScreenSrc, /AXUIElementCopyElementAtPosition/);
  assert.match(guestScreenSrc, /maxProbeParentClimb\s*=\s*3/);
  assert.match(guestScreenSrc, /collectChildStaticText/);
  assert.match(guestScreenSrc, /let redactSensitiveContent\s*=\s*inSensitiveApp\s*&&\s*!isDialogChromeControl/);
  assert.match(guestScreenSrc, /"isPasswordField":\s*isPasswordField/);
  assert.match(guestScreenSrc, /wantSet\.contains\("focused"\)/);
  assert.match(guestScreenSrc, /"focusedElement"/);
  assert.match(guestScreenSrc, /"textSnapshot"/);
  assert.match(guestScreenSrc, /"privacyRedacted"/);
  assert.match(guestScreenSrc, /maxSnapshotItems\s*=\s*40/);
  assert.match(guestScreenSrc, /maxSnapshotValueLength\s*=\s*120/);

  // 2. Host Overlay: preview ghost box, indigo hover-brake, even-odd spotlight cutout (#f97316), viewport-anchored HUD
  assert.match(overlaySrc, /fillRule\s*=\s*\.evenOdd/);
  assert.match(overlaySrc, /#f97316/);
  assert.match(overlaySrc, /#6366f1/);
  assert.match(overlaySrc, /⏸ 悬停软刹车 · 移开继续 \/ 点击接管/);
  assert.match(overlaySrc, /class ViewportHudOverlayView:\s*NSView/);
  assert.match(overlaySrc, /previewPulseDuration:\s*CFTimeInterval\s*=\s*0\.25/);
  assert.match(overlaySrc, /visibleViewportRect:\s*NSRect\?/);

  // 3. Host Hover-Brake (tracking area + 500ms exit debounce); 1:1 Focus Loupe cleanly removed
  assert.match(glassSrc, /options:\s*\[\.mouseEnteredAndExited,\s*\.activeAlways,\s*\.inVisibleRect\]/);
  assert.match(glassSrc, /hoverExitDebounceSeconds:\s*TimeInterval\s*=\s*0\.50/);
  assert.doesNotMatch(glassSrc, /🔍 1:1 焦点/);
  assert.doesNotMatch(glassSrc, /loupeButton/);
  assert.match(glassSrc, /vmView\.automaticallyReconfiguresDisplay\s*=\s*false/);
  assert.match(glassSrc, /masksToBounds\s*=\s*true/);
  assert.match(runnerSrc, /"action":\s*"hover_brake"/);
  assert.doesNotMatch(runnerSrc, /case\s+"vm\.set_mini_loupe":/);

  // 4. Real compiled binary validation for Wave 1 overlay fields (preview, hoverBrake, spotlight, targetRect)
  const spotlightPayload = JSON.stringify({
    visible: true,
    nx: 0.65,
    ny: 0.72,
    preview: false,
    hoverBrake: false,
    spotlight: true,
    targetRect: { nx: 0.60, ny: 0.70, nw: 0.12, nh: 0.05 },
    kind: 'hold',
    badge: '确认点击高危按钮：删除',
    activity: [{ status: 'hold', text: '等待确认点击「删除」' }],
  });
  const spotRes = spawnSync(vmhostBin, ['check-overlay', spotlightPayload], { encoding: 'utf8' });
  assert.equal(spotRes.status, 0, `Expected valid spotlight overlay accepted: ${spotRes.stdout} ${spotRes.stderr}`);
  const spotJson = JSON.parse(spotRes.stdout.trim());
  assert.equal(spotJson.ok, true);
  assert.equal(spotJson.spotlight, true);
  assert.equal(spotJson.preview, false);
  assert.equal(spotJson.hoverBrake, false);
  assert.equal(spotJson.targetRect.nx, 0.6);
  assert.equal(spotJson.targetRect.nw, 0.12);

  const previewPayload = JSON.stringify({
    visible: true,
    nx: 0.4,
    ny: 0.5,
    preview: true,
    hoverBrake: true,
    kind: 'click',
    badge: '即将点击 (576, 450)',
  });
  const prevRes = spawnSync(vmhostBin, ['check-overlay', previewPayload], { encoding: 'utf8' });
  assert.equal(prevRes.status, 0, `Expected valid preview overlay accepted: ${prevRes.stdout} ${prevRes.stderr}`);
  const prevJson = JSON.parse(prevRes.stdout.trim());
  assert.equal(prevJson.preview, true);
  assert.equal(prevJson.hoverBrake, true);

  // Reject malformed Wave 1 overlay payloads strictly
  const invalidWave1Payloads = [
    { preview: 1 }, // non-bool preview
    { hoverBrake: 'yes' }, // non-bool hoverBrake
    { spotlight: 1 }, // non-bool spotlight
    { targetRect: { nx: 0.2, ny: 0.2, nw: 0, nh: 0.1 } }, // nw must be > 0
    { targetRect: { nx: 0.2, ny: 0.2, nw: 0.1, nh: -0.05 } }, // negative nh
    { targetRect: { nx: 0.9, ny: 0.2, nw: 0.2, nh: 0.1 } }, // nx + nw > 1
    { targetRect: { nx: -0.1, ny: 0.2, nw: 0.1, nh: 0.1 } }, // negative nx
    { targetRect: { nx: 0.2, ny: 0.2, nw: 0.1 } }, // missing nh
    { targetRect: 'not-an-object' }, // invalid targetRect type
  ];
  for (const bad of invalidWave1Payloads) {
    const res = spawnSync(vmhostBin, ['check-overlay', JSON.stringify(bad)], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `Expected invalid Wave 1 overlay payload rejected: ${JSON.stringify(bad)}`);
  }
});

test('Wave 2: guest.probe_region, SpatialOverlayView geofences/directives, Option-drag Sketch-to-Steer, and check-spatial (#225)', { skip: !isDarwinArm64 }, () => {
  const overlaySrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'AgentOverlayView.swift'), 'utf8');
  const glassSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const vsockSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VsockBridge.swift'), 'utf8');
  const guestScreenSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'ScreenAndAx.swift'), 'utf8');
  const guestMainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'main.swift'), 'utf8');

  // 1. Guest Agent: guest.probe_region allowlist, bounded traversal, center fallback, strict password/sensitive-app redaction
  assert.match(vsockSrc, /"guest\.probe_region"/);
  assert.match(guestMainSrc, /case\s+"guest\.probe_region":/);
  assert.match(guestScreenSrc, /static func handleProbeRegion/);
  assert.match(guestScreenSrc, /maxRegionVisitedNodes\s*=\s*250/);
  assert.match(guestScreenSrc, /maxRegionControls\s*=\s*24/);
  assert.match(guestScreenSrc, /nodeRect\.intersects\(targetRect\)/);
  assert.match(guestScreenSrc, /let centerSensitiveApp\s*=\s*isSensitiveAppContext/);

  // 2. Host SpatialOverlayView: green allow fence (#10b981), red 45-degree hatched deny fence (#ef4444),
  //    purple steer directive (#a855f7), 1.8s blocked shield flash, hitTest -> nil
  assert.match(overlaySrc, /class SpatialOverlayView:\s*NSView/);
  assert.match(overlaySrc, /#10b981/);
  assert.match(overlaySrc, /#ef4444/);
  assert.match(overlaySrc, /#a855f7/);
  assert.match(overlaySrc, /🚧 允许工作区/);
  assert.match(overlaySrc, /⛔ 禁触区/);
  assert.match(overlaySrc, /🎯 人类指引：/);
  assert.match(overlaySrc, /⛔ 电子围栏拦截/);
  assert.match(overlaySrc, /makeDiagonalHatchLayer/);
  assert.match(overlaySrc, /flashFadeDurationSeconds:\s*TimeInterval\s*=\s*1\.8/);

  // 3. GlassPanel Sketch-to-Steer interaction, Option+Drag shortcut, inline composer without capturesSystemKeys, UDS RPCs
  assert.match(glassSrc, /onInterceptSpatialEvent/);
  assert.match(glassSrc, /let optionShortcut\s*=\s*\(!isHumanControl && mods == \.option\)/);
  assert.match(glassSrc, /if rawW < 12\.0 && rawH < 12\.0/);
  assert.match(glassSrc, /let side:\s*CGFloat\s*=\s*48\.0/);
  assert.match(glassSrc, /guard rawW >= 16\.0,\s*rawH >= 16\.0/);
  assert.match(glassSrc, /vmView\.capturesSystemKeys\s*=\s*false/);
  assert.match(glassSrc, /panel\.makeFirstResponder\(steerTextField\)/);
  assert.match(glassSrc, /min\(1\.0 - nw,\s*Double\(minX \/ w\)\)/);
  assert.match(glassSrc, /if isHumanControl \{\s*vmView\.capturesSystemKeys = true/);
  assert.match(glassSrc, /panel\.resignKey\(\)/);
  assert.match(runnerSrc, /case\s+"vm\.set_spatial_state":/);
  assert.match(runnerSrc, /case\s+"vm\.set_spatial_tool":/);
  assert.match(runnerSrc, /"action":\s*"spatial_directive"/);
  assert.match(runnerSrc, /"action":\s*"spatial_fence_add"/);
  assert.match(runnerSrc, /"action":\s*"spatial_clear_spatial"/);
  assert.match(runnerSrc, /"action":\s*"spatial_tool_changed"/);

  // 4. Real compiled binary validation for SpatialOverlayState via `check-spatial`
  const validSpatial = JSON.stringify({
    fences: [
      { id: 'f-allow-1', kind: 'allow', rect: { nx: 0.1, ny: 0.1, nw: 0.6, nh: 0.7 }, label: '编辑区' },
      { id: 'f-deny-1', kind: 'deny', rect: { nx: 0.75, ny: 0.05, nw: 0.2, nh: 0.3 }, label: '删除菜单' },
    ],
    directives: [
      {
        id: 'd-1',
        rect: { nx: 0.3, ny: 0.4, nw: 0.15, nh: 0.1 },
        instruction: '点击这个按钮\n并保存',
        status: 'pending',
      },
      {
        id: 'd-2',
        rect: { nx: 0.5, ny: 0.5, nw: 0.1, nh: 0.08 },
        instruction: '已确认指引',
        status: 'acknowledged',
      },
    ],
    flashBlocked: { nx: 0.82, ny: 0.15, reason: '命中红区：删除菜单' },
  });
  const okRes = spawnSync(vmhostBin, ['check-spatial', validSpatial], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `Expected valid spatial payload accepted: ${okRes.stdout} ${okRes.stderr}`);
  const okJson = JSON.parse(okRes.stdout.trim());
  assert.equal(okJson.ok, true);
  assert.equal(okJson.fenceCount, 2);
  assert.equal(okJson.directiveCount, 2);
  assert.equal(okJson.hasFlashBlocked, true);
  assert.equal(okJson.firstFenceKind, 'allow');
  assert.equal(okJson.firstDirectiveInstruction, '点击这个按钮 并保存');
  assert.equal(okJson.flashBlocked.reason, '命中红区：删除菜单');

  // Empty state clears cleanly
  const emptyRes = spawnSync(vmhostBin, ['check-spatial', JSON.stringify({ fences: [], directives: [] })], { encoding: 'utf8' });
  assert.equal(emptyRes.status, 0);
  const emptyJson = JSON.parse(emptyRes.stdout.trim());
  assert.equal(emptyJson.fenceCount, 0);
  assert.equal(emptyJson.directiveCount, 0);

  // Reject malformed SpatialOverlayState payloads strictly
  const invalidSpatialPayloads = [
    { fences: Array.from({ length: 9 }, (_, i) => ({ id: `f-${i}`, kind: 'allow', rect: { nx: 0.1, ny: 0.1, nw: 0.1, nh: 0.1 } })) }, // > 8 fences
    { directives: Array.from({ length: 7 }, (_, i) => ({ id: `d-${i}`, rect: { nx: 0.1, ny: 0.1, nw: 0.1, nh: 0.1 }, instruction: 'ok' })) }, // > 6 directives
    { fences: [{ id: 'f1', kind: 'invalid', rect: { nx: 0.1, ny: 0.1, nw: 0.1, nh: 0.1 } }] }, // invalid fence kind
    { fences: [{ id: 'f1', kind: 'allow', rect: { nx: 0.8, ny: 0.1, nw: 0.3, nh: 0.1 } }] }, // nx + nw > 1
    { fences: [{ id: 'f1', kind: 'deny', rect: { nx: 0.1, ny: 0.1, nw: 0, nh: 0.1 } }] }, // nw == 0
    { fences: [{ id: 'f1', kind: 'deny', rect: { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 }, label: 'x'.repeat(61) }] }, // label > 60 chars
    { directives: [{ id: 'd1', rect: { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 }, instruction: '   ' }] }, // empty instruction
    { directives: [{ id: 'd1', rect: { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 }, instruction: 'a'.repeat(201) }] }, // instruction > 200 chars
    { directives: [{ id: 'd1', rect: { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 }, instruction: 'go', status: 'done' }] }, // bad directive status
    { flashBlocked: { nx: 1.2, ny: 0.5 } }, // flash nx > 1
    { flashBlocked: { nx: 0.5, ny: 0.5, reason: 'r'.repeat(121) } }, // flash reason > 120 chars
  ];
  for (const bad of invalidSpatialPayloads) {
    const res = spawnSync(vmhostBin, ['check-spatial', JSON.stringify(bad)], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `Expected invalid spatial payload rejected: ${JSON.stringify(bad)}`);
  }
});

test('Wave 3: Permeable File Membrane drop seam, vm.set_membrane_hud, co-edit HUD, and check-membrane (#237)', { skip: !isDarwinArm64 }, () => {
  const overlaySrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'AgentOverlayView.swift'), 'utf8');
  const glassSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');

  // 1. Drop seam, 1.4s emerald confirm pulse, top-right co-edit & drop toast capsules (hitTest -> nil)
  assert.match(overlaySrc, /struct MembraneHudUpdate/);
  assert.match(overlaySrc, /dropConfirmPulseSeconds:\s*CFTimeInterval\s*=\s*1\.4/);
  assert.match(overlaySrc, /松手即写时复制投喂沙盒/);
  assert.match(overlaySrc, /✏️ 协编避让：/);
  assert.match(overlaySrc, /func setDropZoneHighlight\(/);
  assert.match(overlaySrc, /func triggerDropConfirmPulse\(/);
  assert.match(overlaySrc, /func applyMembraneHud\(/);

  // 2. ViewportTrackingContainerView NSDraggingDestination + vmView.unregisterDraggedTypes() + path sanitization
  assert.match(glassSrc, /registerForDraggedTypes\(\[\.fileURL\]\)/);
  assert.match(glassSrc, /vmView\.unregisterDraggedTypes\(\)/);
  assert.match(glassSrc, /override func draggingEntered\(/);
  assert.match(glassSrc, /override func performDragOperation\(/);
  assert.match(glassSrc, /maxMembraneDropPaths\s*=\s*12/);
  assert.match(glassSrc, /!path\.contains\("\\0"\)/);
  assert.match(glassSrc, /onHudAction\(\.membraneFileDrop\(paths\)\)/);

  // 3. VmRunner UDS RPC vm.set_membrane_hud + ui_action membrane_file_drop
  assert.match(runnerSrc, /"action":\s*"membrane_file_drop"/);
  assert.match(runnerSrc, /case\s+"vm\.set_membrane_hud":/);

  // 4. Real compiled binary validation for MembraneHudUpdate via `check-membrane`
  const validMembrane = JSON.stringify({
    active: true,
    badge: 'report.docx（宿主机编辑中）\nline2',
    flashDrop: '已写时复制投喂 2 项至沙盒',
  });
  const okRes = spawnSync(vmhostBin, ['check-membrane', validMembrane], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `Expected valid membrane HUD accepted: ${okRes.stdout} ${okRes.stderr}`);
  const okJson = JSON.parse(okRes.stdout.trim());
  assert.equal(okJson.ok, true);
  assert.equal(okJson.active, true);
  assert.equal(okJson.badge, 'report.docx（宿主机编辑中） line2');
  assert.equal(okJson.flashDrop, '已写时复制投喂 2 项至沙盒');

  // Flash-only payload (keeps existing co-edit state intact)
  const flashOnlyRes = spawnSync(vmhostBin, ['check-membrane', JSON.stringify({ flashDrop: '已投喂 notes.md' })], { encoding: 'utf8' });
  assert.equal(flashOnlyRes.status, 0);
  const flashOnlyJson = JSON.parse(flashOnlyRes.stdout.trim());
  assert.equal(flashOnlyJson.ok, true);
  assert.equal(flashOnlyJson.hasActive, false);
  assert.equal(flashOnlyJson.flashDrop, '已投喂 notes.md');

  // Reject malformed payloads strictly
  const invalidMembranePayloads = [
    { active: 1 }, // non-bool integer
    { active: 'true' }, // non-bool string
    { active: true, badge: 'b'.repeat(121) }, // badge > 120 chars
    { active: false, flashDrop: 'f'.repeat(121) }, // flashDrop > 120 chars
    { badge: 42 }, // non-string badge
    { flashDrop: ['bad'] }, // non-string flashDrop
  ];
  for (const bad of invalidMembranePayloads) {
    const res = spawnSync(vmhostBin, ['check-membrane', JSON.stringify(bad)], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `Expected invalid membrane HUD rejected: ${JSON.stringify(bad)}`);
  }
});

test('Wave 3.5: Drag-Out-Through-Glass (FileExportBridge, host-internal VSOCK gate, NSFilePromiseProvider, and real binary checks) (#249)', { skip: !isDarwinArm64 }, () => {
  const exportBridgeSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'FileExportBridge.swift'), 'utf8');
  const guestMainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'main.swift'), 'utf8');
  const vsockSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VsockBridge.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const glassSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'), 'utf8');
  const overlaySrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'AgentOverlayView.swift'), 'utf8');
  const buildScriptSrc = fs.readFileSync(path.join(pkgRoot, 'scripts', 'build-vmhost.mjs'), 'utf8');

  // 1. Guest FileExportBridge security & timeout invariants
  assert.match(exportBridgeSrc, /com\.apple\.finder/);
  assert.match(exportBridgeSrc, /finderQueryTimeoutMs:\s*Int\s*=\s*250/);
  assert.match(exportBridgeSrc, /maxSelectedFiles:\s*Int\s*=\s*8/);
  assert.match(exportBridgeSrc, /maxFileSizeBytes:\s*Int64\s*=\s*128\s*\*\s*1024\s*\*\s*1024/);
  assert.match(exportBridgeSrc, /maxChunkBytes:\s*Int\s*=\s*4\s*\*\s*1024\s*\*\s*1024/);
  assert.match(exportBridgeSrc, /O_RDONLY\s*\|\s*O_NOFOLLOW\s*\|\s*O_NONBLOCK\s*\|\s*O_CLOEXEC/);
  assert.match(exportBridgeSrc, /F_GETPATH/);
  assert.match(exportBridgeSrc, /S_IFREG/);
  assert.match(exportBridgeSrc, /POSIX_SPAWN_SETPGROUP\s*\|\s*POSIX_SPAWN_CLOEXEC_DEFAULT/);
  assert.match(exportBridgeSrc, /AXUIElementGetTypeID\(\)/);
  assert.match(exportBridgeSrc, /AXUIElementSetMessagingTimeout\(elem,\s*axMessagingTimeoutSec\)/);
  assert.doesNotMatch(exportBridgeSrc, /\bas!\b/);
  assert.match(exportBridgeSrc, /kill\(-childPid,\s*SIGKILL\)/);
  assert.match(exportBridgeSrc, /pread\(/);
  assert.match(exportBridgeSrc, /"skippedDirectories"/);
  for (const sysRoot of ['/System', '/Library', '/private', '/usr', '/bin', '/sbin', '/dev']) {
    assert.ok(exportBridgeSrc.includes(`"${sysRoot}"`), `Expected forbidden system root ${sysRoot} in FileExportBridge.swift`);
  }
  assert.match(guestMainSrc, /case\s+"guest\.get_selected_files":/);
  assert.match(guestMainSrc, /case\s+"guest\.read_file_chunk":/);

  // 2. Host VsockBridge & VmRunner strict host-internal isolation (zero external UDS/MCP exposure)
  assert.match(vsockSrc, /"guest\.get_selected_files"/);
  assert.match(vsockSrc, /"guest\.read_file_chunk"/);
  assert.match(vsockSrc, /hostInternalOnlyMethods:\s*Set<String>/);
  assert.match(vsockSrc, /func callGuestHostInternal\(/);
  assert.match(vsockSrc, /Disallowed external call to host-internal method/);
  assert.match(runnerSrc, /VsockBridge\.hostInternalOnlyMethods\.contains\(guestMethod\)/);
  assert.match(runnerSrc, /"action":\s*"membrane_file_dragout"/);
  assert.match(runnerSrc, /"fileNames":\s*fileNames/);
  assert.match(buildScriptSrc, /UniformTypeIdentifiers/);

  // 3. Host GlassPanel NSFilePromiseProvider + background OperationQueue + Overlay visuals
  assert.match(glassSrc, /NSFilePromiseProviderDelegate/);
  assert.match(glassSrc, /NSDraggingSource/);
  assert.match(glassSrc, /dragOutExitThresholdPt:\s*CGFloat\s*=\s*12\.0/);
  assert.match(glassSrc, /dragOutQueryBudgetMs:\s*Int\s*=\s*180/);
  assert.match(glassSrc, /dragOutChunkBytes:\s*Int\s*=\s*2\s*\*\s*1024\s*\*\s*1024/);
  assert.match(glassSrc, /func operationQueue\(for filePromiseProvider:\s*NSFilePromiseProvider\)\s*->\s*OperationQueue/);
  assert.match(glassSrc, /beginDraggingSession\(/);
  assert.match(glassSrc, /draggingInfo\.draggingSource\s*==\s*nil/);
  assert.match(glassSrc, /inFlightWrites:\s*Int\s*=\s*0/);
  assert.match(glassSrc, /O_WRONLY\s*\|\s*O_CREAT\s*\|\s*O_EXCL\s*\|\s*O_NOFOLLOW\s*\|\s*O_CLOEXEC/);
  assert.match(glassSrc, /existingType\s*!=\s*S_IFREG/);
  assert.match(glassSrc, /onHudAction\(\.membraneFileDragOut\(cleaned\)\)/);
  assert.match(overlaySrc, /func setDragOutHighlight\(/);
  assert.match(overlaySrc, /func showDragOutConfirm\(/);
  assert.match(overlaySrc, /⬡ 穿玻璃提取：/);
  assert.match(overlaySrc, /📤 已穿玻璃提取/);

  // 4. Real compiled `batonpass-guest-agent` binary tests via `--check-export-chunk`
  const testDir = fs.mkdtempSync(path.join(pkgRoot, '.bp-dragout-test-'));
  try {
    const sampleFile = path.join(testDir, 'payload.bin');
    const sampleBuf = Buffer.alloc(10_000);
    for (let i = 0; i < sampleBuf.length; i += 1) {
      sampleBuf[i] = (i * 31 + 7) & 0xff;
    }
    fs.writeFileSync(sampleFile, sampleBuf);

    // 4a. Multi-chunk pread + base64 reassembly matches byte-for-byte
    const c1 = spawnSync(
      guestAgentBin,
      ['--check-export-chunk', JSON.stringify({ path: sampleFile, offset: 0, length: 4096 })],
      { encoding: 'utf8' },
    );
    assert.equal(c1.status, 0, `Chunk 1 failed: ${c1.stdout} ${c1.stderr}`);
    const j1 = JSON.parse(c1.stdout.trim());
    assert.equal(j1.ok, true);
    assert.equal(j1.bytesRead, 4096);
    assert.equal(j1.totalSize, 10_000);
    assert.equal(j1.eof, false);

    const c2 = spawnSync(
      guestAgentBin,
      ['--check-export-chunk', JSON.stringify({ path: sampleFile, offset: 4096, length: 8192 })],
      { encoding: 'utf8' },
    );
    assert.equal(c2.status, 0, `Chunk 2 failed: ${c2.stdout} ${c2.stderr}`);
    const j2 = JSON.parse(c2.stdout.trim());
    assert.equal(j2.ok, true);
    assert.equal(j2.bytesRead, 5904);
    assert.equal(j2.totalSize, 10_000);
    assert.equal(j2.eof, true);

    const reconstructed = Buffer.concat([
      Buffer.from(j1.dataBase64, 'base64'),
      Buffer.from(j2.dataBase64, 'base64'),
    ]);
    assert.deepEqual(reconstructed, sampleBuf);

    // 4b. Empty 0-byte regular file succeeds with eof=true
    const emptyFile = path.join(testDir, 'empty.txt');
    fs.writeFileSync(emptyFile, '');
    const cEmpty = spawnSync(
      guestAgentBin,
      ['--check-export-chunk', JSON.stringify({ path: emptyFile, offset: 0, length: 1024 })],
      { encoding: 'utf8' },
    );
    assert.equal(cEmpty.status, 0);
    const jEmpty = JSON.parse(cEmpty.stdout.trim());
    assert.equal(jEmpty.bytesRead, 0);
    assert.equal(jEmpty.totalSize, 0);
    assert.equal(jEmpty.eof, true);

    // 4c. Symlink target MUST be rejected via O_NOFOLLOW
    const symFile = path.join(testDir, 'link.bin');
    fs.symlinkSync(sampleFile, symFile);
    const symRes = spawnSync(
      guestAgentBin,
      ['--check-export-chunk', JSON.stringify({ path: symFile, offset: 0, length: 1024 })],
      { encoding: 'utf8' },
    );
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stdout, /SYMLINK_FORBIDDEN/);

    // 4d. Directory target MUST be rejected via S_IFREG
    const dirRes = spawnSync(
      guestAgentBin,
      ['--check-export-chunk', JSON.stringify({ path: testDir, offset: 0, length: 1024 })],
      { encoding: 'utf8' },
    );
    assert.notEqual(dirRes.status, 0);
    assert.match(dirRes.stdout, /NON_REGULAR_FILE/);

    // 4e. FIFO (named pipe) MUST fail immediately without hanging (O_NONBLOCK + S_IFREG)
    const fifoPath = path.join(testDir, 'pipe.fifo');
    execFileSync('/usr/bin/mkfifo', [fifoPath]);
    const fifoRes = spawnSync(
      guestAgentBin,
      ['--check-export-chunk', JSON.stringify({ path: fifoPath, offset: 0, length: 1024 })],
      { encoding: 'utf8', timeout: 3000 },
    );
    assert.notEqual(fifoRes.status, 0);
    assert.match(fifoRes.stdout, /NON_REGULAR_FILE/);

    // 4f. System roots & intermediate symlink directory escape to /etc MUST be rejected (F_GETPATH)
    const etcDirLink = path.join(testDir, 'sneaky-etc');
    fs.symlinkSync('/etc', etcDirLink);
    for (const forbidden of [
      '/etc/hosts',
      '/private/etc/hosts',
      '/System/Library/CoreServices/SystemVersion.plist',
      path.join(etcDirLink, 'hosts'),
    ]) {
      const fRes = spawnSync(
        guestAgentBin,
        ['--check-export-chunk', JSON.stringify({ path: forbidden, offset: 0, length: 1024 })],
        { encoding: 'utf8' },
      );
      assert.notEqual(fRes.status, 0, `Expected forbidden path rejected: ${forbidden}`);
      assert.match(fRes.stdout, /FORBIDDEN_SYSTEM_PATH/);
    }

    // 4g. Oversized chunk length (> 4 MiB), zero length, boolean length, and `..` traversal MUST be rejected
    for (const badReq of [
      { path: sampleFile, offset: 0, length: 4 * 1024 * 1024 + 1 },
      { path: sampleFile, offset: 0, length: 0 },
      { path: sampleFile, offset: 0, length: true },
      { path: sampleFile, offset: -1, length: 1024 },
      { path: `${testDir}/../test/macos-vm.test.mjs`, offset: 0, length: 1024 },
    ]) {
      const bRes = spawnSync(
        guestAgentBin,
        ['--check-export-chunk', JSON.stringify(badReq)],
        { encoding: 'utf8' },
      );
      assert.notEqual(bRes.status, 0, `Expected invalid chunk request rejected: ${JSON.stringify(badReq)}`);
    }
  } finally {
    fs.rmSync(testDir, { recursive: true, force: true });
  }

  // 5. Real compiled `batonpass-vmhost` binary tests via `check-dragout-name`
  const nameCases = [
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\evil.sh', 'evil.sh'],
    ['.zshrc', 'zshrc'],
    ['. .env', 'env'],
    [' . .. .zshrc ', 'zshrc'],
    ['. . . ', 'exported-file'],
    ['..', 'exported-file'],
    ['.', 'exported-file'],
    ['foo:bar/baz:qux.txt', 'baz_qux.txt'],
    ['evil\u202Efdp.exe', 'evilfdp.exe'],
    ['季度报告 2026.pdf', '季度报告 2026.pdf'],
  ];
  for (const [rawName, expected] of nameCases) {
    const res = spawnSync(vmhostBin, ['check-dragout-name', rawName], { encoding: 'utf8' });
    assert.equal(res.status, 0, `check-dragout-name failed for ${JSON.stringify(rawName)}: ${res.stdout} ${res.stderr}`);
    const json = JSON.parse(res.stdout.trim());
    assert.equal(json.ok, true);
    assert.equal(json.sanitized, expected, `Unexpected sanitized name for ${JSON.stringify(rawName)}`);
    assert.ok(!json.sanitized.includes('/') && !json.sanitized.includes('\\') && !json.sanitized.includes(':'));
  }

  // Long filename > 160 bytes truncates cleanly (aligned with Electron <=160 char contract) while preserving extension
  const longName = `${'文档'.repeat(90)}.xlsx`;
  const longRes = spawnSync(vmhostBin, ['check-dragout-name', longName], { encoding: 'utf8' });
  assert.equal(longRes.status, 0);
  const longJson = JSON.parse(longRes.stdout.trim());
  assert.ok(longJson.utf8Bytes <= 160, `Expected <= 160 UTF-8 bytes, got ${longJson.utf8Bytes}`);
  assert.ok(longJson.sanitized.length <= 160, `Expected <= 160 chars, got ${longJson.sanitized.length}`);
  assert.ok(longJson.sanitized.endsWith('.xlsx'), `Expected .xlsx extension preserved, got ${longJson.sanitized}`);
  const longAscii = `${'a'.repeat(210)}.pdf`;
  const longAsciiRes = spawnSync(vmhostBin, ['check-dragout-name', longAscii], { encoding: 'utf8' });
  assert.equal(longAsciiRes.status, 0);
  const longAsciiJson = JSON.parse(longAsciiRes.stdout.trim());
  assert.ok(longAsciiJson.utf8Bytes <= 160 && longAsciiJson.sanitized.length <= 160);
  assert.ok(longAsciiJson.sanitized.endsWith('.pdf'));
});

test('Option B: Persistent local codesign setup, identity resolution, public-only .cer guard, and guest installer migration (#261)', () => {
  // 1. parseCodeSignIdentities parses valid entries, filters expired/revoked, deduplicates SHA-1
  const sampleFindIdentityOut = [
    '  1) a1b2c3d4e5f60123456789abcdef0123456789ab "BatonPass Local Dev"',
    '  2) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Dev (TEAM1)" (CSSMERR_TP_CERT_EXPIRED)',
    '  3) 1111222233334444555566667777888899990000 "Custom Team Signer"',
    '  4) A1B2C3D4E5F60123456789ABCDEF0123456789AB "BatonPass Local Dev"',
    '     2 valid identities found',
  ].join('\n');
  const parsedIds = parseCodeSignIdentities(sampleFindIdentityOut);
  assert.equal(parsedIds.length, 2);
  assert.deepEqual(parsedIds[0], {
    sha1: 'A1B2C3D4E5F60123456789ABCDEF0123456789AB',
    name: DEFAULT_CODESIGN_IDENTITY,
  });
  assert.deepEqual(parsedIds[1], {
    sha1: '1111222233334444555566667777888899990000',
    name: 'Custom Team Signer',
  });
  assert.deepEqual(parseCodeSignIdentities('     0 valid identities found\n'), []);

  // 2. resolveSigningIdentity priority: CLI > env > auto-detect BatonPass Local Dev > ad-hoc `-` fallback
  const autoRes = resolveSigningIdentity({ availableIdentities: parsedIds });
  assert.equal(autoRes.mode, 'persistent');
  assert.equal(autoRes.name, DEFAULT_CODESIGN_IDENTITY);
  assert.equal(autoRes.identity, 'A1B2C3D4E5F60123456789ABCDEF0123456789AB');
  assert.equal(autoRes.source, 'auto');

  const fallbackRes = resolveSigningIdentity({ availableIdentities: [] });
  assert.equal(fallbackRes.mode, 'ad-hoc');
  assert.equal(fallbackRes.identity, '-');
  assert.equal(fallbackRes.source, 'fallback');

  const envRes = resolveSigningIdentity({
    envIdentity: 'Custom Team Signer',
    availableIdentities: parsedIds,
  });
  assert.equal(envRes.mode, 'persistent');
  assert.equal(envRes.name, 'Custom Team Signer');
  assert.equal(envRes.source, 'env');

  const cliOverridesEnv = resolveSigningIdentity({
    cliIdentity: 'a1b2c3d4e5f60123456789abcdef0123456789ab',
    envIdentity: 'Custom Team Signer',
    availableIdentities: parsedIds,
  });
  assert.equal(cliOverridesEnv.mode, 'persistent');
  assert.equal(cliOverridesEnv.name, DEFAULT_CODESIGN_IDENTITY);
  assert.equal(cliOverridesEnv.source, 'cli');

  const explicitAdHoc = resolveSigningIdentity({
    cliIdentity: '-',
    envIdentity: 'Custom Team Signer',
    availableIdentities: parsedIds,
  });
  assert.equal(explicitAdHoc.mode, 'ad-hoc');
  assert.equal(explicitAdHoc.identity, '-');
  assert.equal(explicitAdHoc.source, 'cli');

  // Unknown explicit identity fails closed instead of silently degrading
  assert.throws(
    () => resolveSigningIdentity({ cliIdentity: 'Missing Cert', availableIdentities: parsedIds }),
    /not found/i,
  );
  assert.throws(
    () => resolveSigningIdentity({ envIdentity: '--bad-flag', availableIdentities: parsedIds }),
    /Invalid env signing identity/i,
  );

  // 3. validateCommonName & buildCodeSignOpenSslConfig reject injection and embed required codeSigning extensions
  assert.equal(validateCommonName('BatonPass Local Dev'), 'BatonPass Local Dev');
  const cnf = buildCodeSignOpenSslConfig('BatonPass Local Dev');
  assert.match(cnf, /^CN = BatonPass Local Dev$/m);
  assert.match(cnf, /^basicConstraints = critical, CA:false$/m);
  assert.match(cnf, /^keyUsage = critical, digitalSignature$/m);
  assert.match(cnf, /^extendedKeyUsage = codeSigning$/m);
  for (const badCn of ['', '-', 'a\nCN=evil', 'bad[sec]', 'x=y', 'a;rm -rf /', '$HOME', 'x'.repeat(65)]) {
    assert.throws(() => validateCommonName(badCn), `Expected invalid CN rejected: ${JSON.stringify(badCn)}`);
    assert.throws(() => buildCodeSignOpenSslConfig(badCn));
  }

  // 4. CLI parsers: setup-codesign.mjs & build-vmhost.mjs --sign-identity
  assert.deepEqual(parseSetupCli(['--check', '--json', '--name', 'BatonPass Test']), {
    checkOnly: true,
    json: true,
    help: false,
    commonName: 'BatonPass Test',
  });
  assert.throws(() => parseSetupCli(['--name']), /--name requires/);
  assert.equal(parseCli(['--sign-identity', 'BatonPass Local Dev']).signIdentity, 'BatonPass Local Dev');
  assert.equal(parseCli(['--sign-identity=-']).signIdentity, '-');
  assert.throws(() => parseCli(['--sign-identity']), /--sign-identity requires/);
  assert.throws(() => parseCli(['--sign-identity=']), /--sign-identity requires/);

  // 5. Public-only `.cer` guard (`validatePublicCertPem` / `extractMatchingCertPem`) tested on real LibreSSL output
  if (isDarwinArm64) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-cer-guard-test-'));
    try {
      fs.chmodSync(tmpDir, 0o700);
      const cnfPath = path.join(tmpDir, 'codesign.cnf');
      const keyPath = path.join(tmpDir, 'private.key');
      const cerPath = path.join(tmpDir, 'public.cer');
      fs.writeFileSync(cnfPath, buildCodeSignOpenSslConfig('BatonPass Unit Test'), { mode: 0o600 });
      fs.writeFileSync(keyPath, '', { mode: 0o600, flag: 'wx' });
      execFileSync(
        '/usr/bin/openssl',
        [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '30',
          '-config', cnfPath, '-keyout', keyPath, '-out', cerPath,
        ],
        { stdio: 'pipe' },
      );
      const publicPem = fs.readFileSync(cerPath, 'utf8');
      const privateKeyPem = fs.readFileSync(keyPath, 'utf8');

      const okCert = validatePublicCertPem(publicPem);
      assert.match(okCert.sha1, /^[0-9A-F]{40}$/);
      assert.equal(extractMatchingCertPem(publicPem, okCert.sha1).sha1, okCert.sha1);

      // Must reject private keys, cert+key bundles, multi-cert bundles, and wrong SHA-1
      assert.throws(() => validatePublicCertPem(privateKeyPem), /PRIVATE KEY/i);
      assert.throws(() => validatePublicCertPem(`${publicPem}\n${privateKeyPem}`), /PRIVATE KEY/i);
      assert.throws(() => validatePublicCertPem(`${publicPem}\n${publicPem}`), /single public X\.509/i);
      assert.throws(() => extractMatchingCertPem(publicPem, '0'.repeat(40)), /No exported public certificate matched/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 6. Real read-only `setup-codesign.mjs --check --json` CLI check (0 keychain mutations)
    const setupScript = path.join(pkgRoot, 'scripts', 'setup-codesign.mjs');
    const checkOut = execFileSync(process.execPath, [setupScript, '--check', '--json'], { encoding: 'utf8' }).trim();
    const checkJson = JSON.parse(checkOut);
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.name, DEFAULT_CODESIGN_IDENTITY);
    assert.equal(typeof checkJson.exists, 'boolean');
    assert.equal(checkJson.created, false);

    // 7. Verify root package.json exposes `setup:codesign` & setup-codesign.mjs P0-6 fail-closed exact SHA-1 verification
    const rootPkg = JSON.parse(fs.readFileSync(path.resolve(pkgRoot, '..', '..', 'package.json'), 'utf8'));
    assert.equal(rootPkg.scripts['setup:codesign'], 'node packages/macos-vm/scripts/setup-codesign.mjs');
    const setupSrc = fs.readFileSync(setupScript, 'utf8');
    assert.match(setupSrc, /crypto\.randomBytes\(24\)\.toString\('hex'\)/);
    assert.match(setupSrc, /env:BATONPASS_P12_PASS/);
    assert.match(setupSrc, /SECURITY_BIN,\s*\['-i'\]/);
    assert.match(setupSrc, /zeroizeAndUnlinkFile/);
    assert.match(setupSrc, /const verified = verifyImportedIdentitySha1\(updated,\s*certInfo\.sha1\)/);
    assert.match(setupSrc, /if \(!verified\)\s*\{[\s\S]*ok:\s*false[\s\S]*throw new Error/);
    assert.doesNotMatch(setupSrc, /updated\.find\(\(id\) => id\.name === safeCn\)/, 'Must NOT fuzzily fall back to same Common Name after import');

    // Exact SHA-1 post-import verification rejects same-name different-SHA1 cert (P0-6)
    const targetSha1 = 'A1B2C3D4E5F60123456789ABCDEF0123456789AB';
    const wrongSameName = [{ sha1: 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF', name: DEFAULT_CODESIGN_IDENTITY }];
    assert.equal(verifyImportedIdentitySha1(wrongSameName, targetSha1), null);
    assert.equal(verifyImportedIdentitySha1(parsedIds, targetSha1)?.sha1, targetSha1);
    assert.equal(verifyImportedIdentitySha1(parsedIds, 'not-a-sha1'), null);

    // 8. Verify generated Install BatonPass Agent.command syntax (`zsh -n`) & P0-6 staging-first fail-closed verification
    const installerSrc = buildInstallGuestAgentScript();
    assert.match(installerSrc, new RegExp(GUEST_CERT_FILENAME.replace('.', '\\.')));
    assert.match(installerSrc, /PRIVATE KEY\|BEGIN PKCS\|ENCRYPTED/);
    assert.match(installerSrc, /ANY_BEGIN_COUNT/);
    assert.match(installerSrc, /add-trusted-cert -p codeSign -r trustRoot/);
    assert.doesNotMatch(installerSrc, /grep -Fiq/, 'Must avoid grep -q in pipefail pipeline to prevent SIGPIPE (141)');
    assert.match(installerSrc, /KC_CERTS="\$\(\/usr\/bin\/security find-certificate/);
    assert.match(installerSrc, /\^\(#\[\[:space:\]\]\*\)\?designated => /);
    assert.match(installerSrc, /STAGING_BIN="\$\{INSTALL_BIN\}\.staging"/);
    assert.match(installerSrc, /preverify_staged_guest_binary_before_trust/);
    assert.match(installerSrc, /verify_staged_guest_binary/);
    assert.match(installerSrc, /CERT_TRUSTED_THIS_RUN/);
    assert.match(installerSrc, /remove-trusted-cert/);
    assert.match(installerSrc, /codesign --verify --strict -R/);
    assert.doesNotMatch(installerSrc, /codesign --force --sign -/, 'Installer MUST NOT blindly ad-hoc re-sign incoming binaries');
    const preverifyPos = installerSrc.indexOf('if ! preverify_staged_guest_binary_before_trust');
    const trustPos = installerSrc.indexOf('add-trusted-cert -p codeSign -r trustRoot');
    const verifyPos = installerSrc.indexOf('if ! verify_staged_guest_binary');
    const swapPos = installerSrc.indexOf('mv -f "${STAGING_BIN}" "${INSTALL_BIN}"');
    const kickstartPos = installerSrc.indexOf('launchctl kickstart');
    assert.ok(
      preverifyPos > 0 && trustPos > preverifyPos && verifyPos > trustPos && swapPos > verifyPos && kickstartPos > swapPos,
      'Pre-trust verification MUST precede add-trusted-cert, which MUST precede strict verification, atomic swap, and launchctl kickstart',
    );
    assert.match(installerSrc, /持久证书匹配，辅助功能与录屏权限已自动保留，无需重勾/);
    assert.match(installerSrc, /\[ "\$\{OLD_IS_ADHOC\}" -eq 1 \] \|\| \[ "\$\{OLD_IS_PERSISTENT\}" -eq 1 \]/);
    assert.match(installerSrc, /tccutil reset Accessibility/);
    assert.match(installerSrc, /tccutil reset ScreenCapture/);
    assert.match(installerSrc, /已切换持久证书签名！这是最后一次勾选权限/);
    assert.match(installerSrc, /\*"certificate leaf"\*\|\*"certificate root"\*/);

    const installerFile = path.join(guestToolsDir, 'Install BatonPass Agent.command');
    assert.ok(fs.existsSync(installerFile));
    execFileSync('/bin/zsh', ['-n', installerFile], { stdio: 'pipe' });

    // 8b. Regression test under `zsh -euo pipefail`: extract_designated_req + P0-6 pre-trust & staging failure injection
    //     Proves unsigned / wrong-id / tampered / cert-mismatch / downgrade binaries fail-closed BEFORE trusting cert or overwriting INSTALL_BIN!
    const fnMatch = installerSrc.match(/extract_designated_req\(\)\s*\{[\s\S]*?\n\}/);
    const preverifyFnMatch = installerSrc.match(/preverify_staged_guest_binary_before_trust\(\)\s*\{[\s\S]*?\n\}/);
    const verifyFnMatch = installerSrc.match(/verify_staged_guest_binary\(\)\s*\{[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'Expected extract_designated_req function in Install BatonPass Agent.command');
    assert.ok(preverifyFnMatch, 'Expected preverify_staged_guest_binary_before_trust function in Install BatonPass Agent.command');
    assert.ok(verifyFnMatch, 'Expected verify_staged_guest_binary function in Install BatonPass Agent.command');
    const zshTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-zsh-p06-'));
    try {
      const unsignedFile = path.join(zshTmp, 'unsigned-bin');
      fs.writeFileSync(unsignedFile, 'not-a-macho-binary', 'utf8');

      const harness = [
        'set -euo pipefail',
        fnMatch[0],
        `OUT_UNSIGNED="$(extract_designated_req "${unsignedFile}")"`,
        `OUT_SIGNED="$(extract_designated_req "${guestAgentBin}")"`,
        'BIG_LIST="$(printf "SHA-1 hash: AAAA000000000000000000000000000000000000\\n"; for i in {1..3000}; do printf "SHA-1 hash: BBBB000000000000000000000000000000000000\\n"; done)"',
        'printf "%s\\n" "${BIG_LIST}" | /usr/bin/grep -Fi "SHA-1 hash: AAAA000000000000000000000000000000000000" >/dev/null 2>&1',
        'printf "UNSIGNED=[%s]\\nSIGNED=[%s]\\n" "${OUT_UNSIGNED}" "${OUT_SIGNED}"',
      ].join('\n');
      const zshRes = spawnSync('/bin/zsh', ['-c', harness], { encoding: 'utf8' });
      assert.equal(zshRes.status, 0, `zsh -euo pipefail regression failed: status=${zshRes.status} stderr=${zshRes.stderr}`);
      assert.match(zshRes.stdout, /UNSIGNED=\[\]/);
      assert.match(zshRes.stdout, /SIGNED=\[.*(?:cdhash|certificate leaf|certificate root).*\]/);

      // Prepare tampered & wrong-identifier Mach-O binaries cloned from guestAgentBin
      const wrongIdBin = path.join(zshTmp, 'wrong-id-bin');
      fs.copyFileSync(guestAgentBin, wrongIdBin);
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'com.evil.spoof', '--', wrongIdBin], { stdio: 'pipe' });

      const tamperedBin = path.join(zshTmp, 'tampered-bin');
      fs.copyFileSync(guestAgentBin, tamperedBin);
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'dev.batonpass.guest-agent', '--', tamperedBin], { stdio: 'pipe' });
      const tamperBuf = fs.readFileSync(tamperedBin);
      tamperBuf[Math.floor(tamperBuf.length / 2)] ^= 0xff;
      fs.writeFileSync(tamperedBin, tamperBuf, { mode: 0o755 });

      const validAdHocBin = path.join(zshTmp, 'valid-adhoc-bin');
      fs.copyFileSync(guestAgentBin, validAdHocBin);
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'dev.batonpass.guest-agent', '--', validAdHocBin], { stdio: 'pipe' });

      const installBin = path.join(zshTmp, 'installed-agent');
      const stagingBin = `${installBin}.staging`;
      const sentinelContent = 'ORIGINAL-GOOD-GUEST-AGENT-V1';
      fs.writeFileSync(installBin, sentinelContent, 'utf8');

      const runStageAndSwap = (srcPath, isPersistentFlag, certSha1) => {
        const script = [
          'set -euo pipefail',
          verifyFnMatch[0],
          `STAGING_BIN="${stagingBin}"`,
          `INSTALL_BIN="${installBin}"`,
          `cp -f "${srcPath}" "${stagingBin}"`,
          `chmod 755 "${stagingBin}"`,
          `if ! verify_staged_guest_binary "${stagingBin}" "dev.batonpass.guest-agent" "${isPersistentFlag}" "${certSha1}"; then`,
          `  rm -f "${stagingBin}"`,
          '  exit 1',
          'fi',
          `mv -f "${stagingBin}" "${installBin}"`,
        ].join('\n');
        return spawnSync('/bin/zsh', ['-c', script], { encoding: 'utf8' });
      };

      // Failure injection 1: unsigned binary
      assert.notEqual(runStageAndSwap(unsignedFile, '0', '').status, 0);
      assert.equal(fs.existsSync(stagingBin), false);
      assert.equal(fs.readFileSync(installBin, 'utf8'), sentinelContent);

      // Failure injection 2: wrong Identifier (`com.evil.spoof`)
      assert.notEqual(runStageAndSwap(wrongIdBin, '0', '').status, 0);
      assert.equal(fs.existsSync(stagingBin), false);
      assert.equal(fs.readFileSync(installBin, 'utf8'), sentinelContent);

      // Failure injection 3: tampered signed binary
      assert.notEqual(runStageAndSwap(tamperedBin, '0', '').status, 0);
      assert.equal(fs.existsSync(stagingBin), false);
      assert.equal(fs.readFileSync(installBin, 'utf8'), sentinelContent);

      // Failure injection 4: persistent mode with mismatched certificate SHA-1
      assert.notEqual(runStageAndSwap(validAdHocBin, '1', '0'.repeat(40)).status, 0);
      assert.equal(fs.existsSync(stagingBin), false);
      assert.equal(fs.readFileSync(installBin, 'utf8'), sentinelContent);

      // Failure injection 5: downgrade attack (CERT_SHA1 present, but binary is ad-hoc is_persistent=0)
      assert.notEqual(runStageAndSwap(validAdHocBin, '0', 'A'.repeat(40)).status, 0);
      assert.equal(fs.existsSync(stagingBin), false);
      assert.equal(fs.readFileSync(installBin, 'utf8'), sentinelContent);

      // Failure injection 6: persistent binary with missing CERT_SHA1
      assert.notEqual(runStageAndSwap(validAdHocBin, '1', '').status, 0);
      assert.equal(fs.existsSync(stagingBin), false);
      assert.equal(fs.readFileSync(installBin, 'utf8'), sentinelContent);

      // Failure injection 7 (pre-trust gate): mismatched DR leaf SHA-1 MUST abort BEFORE Keychain trust would be called
      const runPreverify = (srcPath, isPersistentFlag, certSha1, fakeDr) => {
        const script = [
          'set -euo pipefail',
          preverifyFnMatch[0],
          `preverify_staged_guest_binary_before_trust "${srcPath}" "dev.batonpass.guest-agent" "${isPersistentFlag}" "${certSha1}" '${fakeDr}'`,
        ].join('\n');
        return spawnSync('/bin/zsh', ['-c', script], { encoding: 'utf8' });
      };
      const shaA = 'A'.repeat(40);
      const shaB = 'B'.repeat(40);
      assert.notEqual(
        runPreverify(validAdHocBin, '1', shaA, `identifier "dev.batonpass.guest-agent" and certificate leaf = H"${shaB}"`).status,
        0,
        'Pre-trust gate MUST reject mismatched leaf cert SHA-1 before touching Keychain',
      );
      assert.notEqual(
        runPreverify(validAdHocBin, '1', shaA, 'identifier "dev.batonpass.guest-agent" and certificate leaf[subject.CN] = "BatonPass Local CodeSign"').status,
        0,
        'Pre-trust gate MUST fail closed when neither DR hash nor extracted leaf cert proves exact SHA-1 match',
      );
      assert.notEqual(
        runPreverify(wrongIdBin, '1', shaA, `identifier "dev.batonpass.guest-agent" and certificate leaf = H"${shaA}"`).status,
        0,
        'Pre-trust gate MUST reject wrong binary Identifier even if DR string were spoofed',
      );
      assert.equal(
        runPreverify(validAdHocBin, '1', shaA, `identifier "dev.batonpass.guest-agent" and certificate leaf = H"${shaA.toLowerCase()}"`).status,
        0,
        'Pre-trust gate MUST accept case-insensitive exact leaf cert SHA-1 binding + matching Identifier',
      );
      assert.equal(
        runPreverify(validAdHocBin, '0', '', 'cdhash H"1234"').status,
        0,
        'Pre-trust gate MUST accept valid ad-hoc binary when no persistent cert is present',
      );

      // Positive check: valid signed binary with matching Identifier swaps cleanly
      const okSwap = runStageAndSwap(validAdHocBin, '0', '');
      assert.equal(okSwap.status, 0, `Expected valid staged binary to swap: ${okSwap.stdout} ${okSwap.stderr}`);
      assert.equal(fs.existsSync(stagingBin), false);
      assert.deepEqual(fs.readFileSync(installBin), fs.readFileSync(validAdHocBin));
    } finally {
      fs.rmSync(zshTmp, { recursive: true, force: true });
    }

    // 9. Verify compiled binaries carry stable identifiers (`dev.batonpass.{clone,vmhost,guest-agent}`)
    for (const [binPath, expectedId] of [
      [cloneBin, 'dev.batonpass.clone'],
      [vmhostBin, 'dev.batonpass.vmhost'],
      [guestAgentBin, 'dev.batonpass.guest-agent'],
    ]) {
      const info = spawnSync('/usr/bin/codesign', ['-dv', binPath], { encoding: 'utf8' });
      assert.equal(info.status, 0, `codesign -dv failed for ${binPath}: ${info.stderr}`);
      assert.match(info.stderr + info.stdout, new RegExp(`Identifier=${expectedId.replace(/\./g, '\\.')}`));
    }
  }
});

test('Wave 4: Passive TrajectoryRecorder (zero-length password blinding, listenOnly CGEventTap, VsockBridge allowlist, and --check-trajectory-sanitize) (#271)', { skip: !isDarwinArm64 }, () => {
  const trajSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'TrajectoryRecorder.swift'), 'utf8');
  const screenSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'ScreenAndAx.swift'), 'utf8');
  const guestMainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'main.swift'), 'utf8');
  const vsockSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VsockBridge.swift'), 'utf8');
  const buildScriptSrc = fs.readFileSync(path.join(pkgRoot, 'scripts', 'build-vmhost.mjs'), 'utf8');

  // 1. Source invariants: default OFF, 3-state fail-closed focus, bounded backpressure (64), listenOnly CGEventTap, zero kAXValueAttribute/as!
  assert.match(trajSrc, /private var recordingEnabled:\s*Bool\s*=\s*false/, 'P0-5: TrajectoryRecorder MUST default to recordingEnabled = false');
  assert.match(trajSrc, /enum FocusSensitivityState/);
  assert.match(trajSrc, /case allowed/);
  assert.match(trajSrc, /case sensitive/);
  assert.match(trajSrc, /case unknown/);
  assert.match(trajSrc, /maxPendingEnrich:\s*Int\s*=\s*64/);
  assert.match(trajSrc, /droppedBackpressureCount/);
  assert.match(trajSrc, /"bufferCleared":\s*clearBuffer/);
  assert.match(trajSrc, /options:\s*\.listenOnly/);
  assert.match(trajSrc, /\.cgSessionEventTap/);
  assert.match(trajSrc, /\.tapDisabledByTimeout/);
  assert.match(trajSrc, /\.tapDisabledByUserInput/);
  assert.match(trajSrc, /didActivateApplicationNotification/);
  assert.match(trajSrc, /maxBufferedEvents:\s*Int\s*=\s*160/);
  assert.match(trajSrc, /typingIdleFlushMs:\s*Int64\s*=\s*700/);
  assert.match(trajSrc, /scrollAggregateWindowMs:\s*Int64\s*=\s*500/);
  assert.match(trajSrc, /dragThresholdPt:\s*Double\s*=\s*14\.0/);
  assert.match(trajSrc, /axMessagingTimeoutSec:\s*Float\s*=\s*0\.05/);
  assert.match(trajSrc, /maxAxParentClimb:\s*Int\s*=\s*3/);
  assert.match(trajSrc, /AXUIElementCopyElementAtPosition/);
  assert.match(trajSrc, /ScreenAndAx\.isSensitiveApp/);
  assert.match(trajSrc, /ScreenAndAx\.isSensitiveAxElement/);
  assert.match(trajSrc, /probeCurrentFocusContext\(forceRefresh:\s*stateMachine\.hasPendingTyping\)/);
  assert.match(trajSrc, /cached\.ctx\.isRedacted,\s*\n\s*\(nowMs - cached\.checkedAtMs\) < 150/);
  assert.doesNotMatch(trajSrc, /cached\.ctx\.isRedacted \? 150 : 60/, 'P0-5: MUST NOT fail-open cache .allowed focus state');
  assert.match(trajSrc, /CFRunLoopStop\(r\)/, 'P0-5: Disabling recording must tear down active CGEventTap run loop');
  assert.match(trajSrc, /flushTyping\(currentlyRedacted:\s*redactedTarget \|\| prevRedacted\)/);
  const trajCodeOnly = trajSrc.replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(trajCodeOnly, /kAXValueAttribute/, 'TrajectoryRecorder MUST NEVER read kAXValueAttribute');
  assert.doesNotMatch(trajCodeOnly, /keyboardGetUnicodeString/, 'TrajectoryRecorder MUST NEVER read typed Unicode chars');
  assert.doesNotMatch(trajCodeOnly, /\bas!\b/, 'TrajectoryRecorder MUST NOT use unchecked force casts');
  assert.match(screenSrc, /static func isSensitiveApp\(/);

  // 2. Guest RPC & Host VsockBridge allowlist (P0-5: main.swift must NOT auto-start tap at boot)
  assert.match(guestMainSrc, /case\s+"guest\.drain_trajectory":/);
  assert.match(guestMainSrc, /case\s+"guest\.set_trajectory_recording":/);
  assert.match(guestMainSrc, /--check-trajectory-sanitize/);
  const guestMainCodeOnly = guestMainSrc.replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(guestMainCodeOnly, /TrajectoryRecorder\.shared\.startIfPermitted\(\)/, 'P0-5: main.swift must NOT enable passive recording on startup');
  assert.match(vsockSrc, /"guest\.drain_trajectory"/);
  assert.match(vsockSrc, /"guest\.set_trajectory_recording"/);
  const hostInternalBlock = vsockSrc.match(/hostInternalOnlyMethods:\s*Set<String>\s*=\s*\[[\s\S]*?\]/)?.[0] ?? '';
  assert.ok(!hostInternalBlock.includes('guest.drain_trajectory'));
  assert.ok(!hostInternalBlock.includes('guest.set_trajectory_recording'));
  assert.match(buildScriptSrc, /TrajectoryRecorder\.swift/);

  // 3. Real compiled `batonpass-guest-agent --check-trajectory-sanitize` tests
  // 3a. Password field zero-length blinding: 12 keystrokes + Cmd+V + Return MUST collapse to 1 event with charCount=0 & zero plaintext/hotkey
  const passwordInputs = [];
  for (let i = 0; i < 12; i += 1) {
    passwordInputs.push({
      type: 'key',
      keyCode: 0,
      text: 'SuperSecretPassword123!',
      timestampMs: 1_700_000_000_000 + i * 50,
      appName: 'Safari',
      bundleId: 'com.apple.Safari',
      windowTitle: 'Login Portal',
      focusedRole: 'AXSecureTextField',
      focusedLabel: 'Password',
    });
  }
  passwordInputs.push(
    {
      type: 'key',
      keyCode: 9,
      hasCmd: true,
      timestampMs: 1_700_000_000_700,
      appName: 'Safari',
      focusedRole: 'AXSecureTextField',
    },
    {
      type: 'key',
      keyCode: 36,
      timestampMs: 1_700_000_000_800,
      appName: 'Safari',
      focusedRole: 'AXSecureTextField',
    },
  );
  const pwRes = spawnSync(
    guestAgentBin,
    ['--check-trajectory-sanitize', JSON.stringify({ inputs: passwordInputs })],
    { encoding: 'utf8' },
  );
  assert.equal(pwRes.status, 0, `password sanitize failed: ${pwRes.stdout} ${pwRes.stderr}`);
  assert.ok(!pwRes.stdout.includes('SuperSecretPassword123!'), 'Plaintext password MUST never appear');
  assert.ok(!pwRes.stdout.includes('Cmd+V'), 'Hotkey inside password box MUST be blinded');
  assert.ok(!pwRes.stdout.includes('Return'), 'Return inside password box MUST be blinded');
  const pwJson = JSON.parse(pwRes.stdout.trim());
  assert.equal(pwJson.ok, true);
  assert.equal(pwJson.events.length, 1, 'Consecutive password inputs must coalesce to 1 blinded placeholder (zero length side channel)');
  assert.equal(pwJson.events[0].kind, 'type_summary');
  assert.equal(pwJson.events[0].privacyRedacted, true);
  assert.equal(pwJson.events[0].charCount, 0);
  assert.equal(pwJson.events[0].summary, '隐私或未知焦点（已致盲）');
  assert.equal(pwJson.events[0].windowTitle, undefined);
  assert.equal(pwJson.events[0].targetLabel, undefined);
  assert.equal(pwJson.events[0].hotkey, undefined);

  // 3b. Sensitive App (1Password / Keychain Access) blinding + SecurityAgent activation race:
  //     unflushed keystrokes typed right as SecurityAgent/1Password pops up MUST be discarded (charCount=0, never leaked!)
  const sensAppInputs = [
    // 3 keystrokes arrive in allowed Safari field right before didActivateApplicationNotification delivers SecurityAgent switch
    { type: 'key', keyCode: 0, text: 'pw1', appName: 'Safari', focusedRole: 'AXTextField', timestampMs: 1_700_000_009_940 },
    { type: 'key', keyCode: 1, text: 'pw2', appName: 'Safari', focusedRole: 'AXTextField', timestampMs: 1_700_000_009_960 },
    { type: 'key', keyCode: 2, text: 'pw3', appName: 'Safari', focusedRole: 'AXTextField', timestampMs: 1_700_000_009_980 },
    { type: 'app_switch', appName: 'SecurityAgent', bundleId: 'com.apple.SecurityAgent', timestampMs: 1_700_000_010_000 },
    { type: 'app_switch', appName: '1Password', bundleId: 'com.1password.1password', timestampMs: 1_700_000_010_050 },
    { type: 'key', keyCode: 8, hasCmd: true, appName: '1Password', bundleId: 'com.1password.1password', timestampMs: 1_700_000_010_100 },
    { type: 'scroll', x: 200, y: 300, deltaY: -4, appName: '1Password', bundleId: 'com.1password.1password', timestampMs: 1_700_000_010_150 },
    { type: 'mouse_down', x: 200, y: 300, appName: '1Password', bundleId: 'com.1password.1password', timestampMs: 1_700_000_010_200 },
    { type: 'mouse_up', x: 200, y: 300, appName: '1Password', bundleId: 'com.1password.1password', targetLabel: 'Reveal Secret', timestampMs: 1_700_000_010_250 },
  ];
  const sensRes = spawnSync(
    guestAgentBin,
    ['--check-trajectory-sanitize', JSON.stringify({ inputs: sensAppInputs })],
    { encoding: 'utf8' },
  );
  assert.equal(sensRes.status, 0);
  assert.ok(!sensRes.stdout.includes('1Password'));
  assert.ok(!sensRes.stdout.includes('SecurityAgent'));
  assert.ok(!sensRes.stdout.includes('Reveal Secret'));
  assert.ok(!sensRes.stdout.includes('Cmd+C'));
  assert.ok(!sensRes.stdout.includes('"charCount":3'), 'Pre-switch typing burst entering SecurityAgent MUST NOT leak charCount');
  const sensJson = JSON.parse(sensRes.stdout.trim());
  assert.equal(sensJson.events.length, 1);
  assert.equal(sensJson.events[0].privacyRedacted, true);
  assert.equal(sensJson.events[0].charCount, 0);

  // 3c. P0-5 `.unknown` focus fail-closed indistinguishability:
  //     3 keystrokes vs 19 keystrokes + hotkeys when focusedRole is missing or AX fails MUST produce IDENTICAL output (zero length side-channel!)
  const makeUnknownInputs = (keyCount, opts = {}) => [
    ...Array.from({ length: keyCount }, (_, i) => ({
      type: 'key',
      keyCode: i % 10,
      text: `secret-${i}`,
      appName: 'Safari',
      bundleId: 'com.apple.Safari',
      windowTitle: 'Account Settings',
      ...(opts.focusedRole !== undefined ? { focusedRole: opts.focusedRole } : {}),
      ...(opts.axFailed ? { axFailed: true } : {}),
      timestampMs: 1_700_000_015_000 + i * 35,
    })),
    {
      type: 'key',
      keyCode: 9,
      hasCmd: true,
      appName: 'Safari',
      windowTitle: 'Account Settings',
      ...(opts.focusedRole !== undefined ? { focusedRole: opts.focusedRole } : {}),
      ...(opts.axFailed ? { axFailed: true } : {}),
      timestampMs: 1_700_000_015_900,
    },
  ];
  const runUnknown = (inputs) => {
    const res = spawnSync(guestAgentBin, ['--check-trajectory-sanitize', JSON.stringify({ inputs })], { encoding: 'utf8' });
    assert.equal(res.status, 0, `unknown focus sanitize failed: ${res.stdout} ${res.stderr}`);
    assert.ok(!res.stdout.includes('Cmd+V'), 'Hotkey in .unknown focus MUST be blinded');
    assert.ok(!res.stdout.includes('Account Settings'), 'windowTitle in .unknown focus MUST be blinded');
    return JSON.parse(res.stdout.trim()).events;
  };
  const unk3Missing = runUnknown(makeUnknownInputs(3));
  const unk19Missing = runUnknown(makeUnknownInputs(19));
  const unk19AxFail = runUnknown(makeUnknownInputs(19, { focusedRole: 'AXTextField', axFailed: true }));
  const unk19AxUnknown = runUnknown(makeUnknownInputs(19, { focusedRole: 'AXUnknown' }));
  assert.deepEqual(unk3Missing, unk19Missing, '3-key and 19-key .unknown focus outputs MUST be indistinguishable');
  assert.deepEqual(unk3Missing, unk19AxFail, 'AX-failed .unknown focus output MUST match missing-role blinded placeholder');
  assert.deepEqual(unk3Missing, unk19AxUnknown, 'AXUnknown role output MUST match missing-role blinded placeholder');
  assert.equal(unk3Missing.length, 1);
  assert.equal(unk3Missing[0].kind, 'type_summary');
  assert.equal(unk3Missing[0].privacyRedacted, true);
  assert.equal(unk3Missing[0].charCount, 0);
  assert.equal(unk3Missing[0].summary, '隐私或未知焦点（已致盲）');

  // 3d. Normal confirmed `.allowed` workflow: typing aggregates charCount (zero plaintext), hotkeys whitelisted,
  //     click vs double_click vs right_click vs drag (>=14pt), scroll coalesced
  const normalInputs = [
    { type: 'app_switch', appName: 'Notes', bundleId: 'com.apple.Notes', timestampMs: 1_700_000_020_000 },
    // 5 ordinary keystrokes -> 1 type_summary with charCount=5 and ZERO plaintext text
    ...Array.from({ length: 5 }, (_, i) => ({
      type: 'key',
      keyCode: 11,
      text: 'plain-typed-secret-never-stored',
      appName: 'Notes',
      windowTitle: 'Meeting Notes',
      focusedRole: 'AXTextArea',
      timestampMs: 1_700_000_020_100 + i * 40,
    })),
    // Cmd+S flushes typing burst first, then records hotkey (confirmed non-sensitive focusedRole)
    { type: 'key', keyCode: 1, hasCmd: true, appName: 'Notes', windowTitle: 'Meeting Notes', focusedRole: 'AXTextArea', timestampMs: 1_700_000_020_400 },
    // Structural nav key Return -> hotkey
    { type: 'key', keyCode: 36, appName: 'Notes', focusedRole: 'AXTextArea', timestampMs: 1_700_000_020_500 },
    // Click (dist = 4pt < 14pt)
    { type: 'mouse_down', x: 100, y: 100, clickState: 1, appName: 'Notes', targetRole: 'AXButton', timestampMs: 1_700_000_021_000 },
    { type: 'mouse_up', x: 104, y: 100, clickState: 1, appName: 'Notes', targetRole: 'AXButton', targetLabel: '保存', timestampMs: 1_700_000_021_050 },
    // Drag (dist = 20pt >= 14pt)
    { type: 'mouse_down', x: 200, y: 200, clickState: 1, appName: 'Notes', targetRole: 'AXImage', timestampMs: 1_700_000_022_000 },
    { type: 'mouse_up', x: 220, y: 200, clickState: 1, appName: 'Notes', targetRole: 'AXImage', targetLabel: '图1', timestampMs: 1_700_000_022_200 },
    // Double-click (clickState=2)
    { type: 'mouse_down', x: 300, y: 300, clickState: 1, appName: 'Notes', targetRole: 'AXCell', timestampMs: 1_700_000_023_000 },
    { type: 'mouse_up', x: 300, y: 300, clickState: 1, appName: 'Notes', targetRole: 'AXCell', targetLabel: '报告.pdf', timestampMs: 1_700_000_023_030 },
    { type: 'mouse_down', x: 301, y: 300, clickState: 2, appName: 'Notes', targetRole: 'AXCell', timestampMs: 1_700_000_023_120 },
    { type: 'mouse_up', x: 301, y: 300, clickState: 2, appName: 'Notes', targetRole: 'AXCell', targetLabel: '报告.pdf', timestampMs: 1_700_000_023_150 },
    // Right-click
    { type: 'mouse_down', button: 'right', x: 400, y: 400, appName: 'Notes', targetRole: 'AXCell', targetLabel: '文件夹', timestampMs: 1_700_000_024_000 },
    // 4 scroll events within 200ms -> coalesce into 1 scroll
    { type: 'scroll', x: 500, y: 500, deltaY: -4, appName: 'Notes', focusedRole: 'AXScrollArea', timestampMs: 1_700_000_025_000 },
    { type: 'scroll', x: 500, y: 500, deltaY: -5, appName: 'Notes', focusedRole: 'AXScrollArea', timestampMs: 1_700_000_025_060 },
    { type: 'scroll', x: 500, y: 500, deltaY: -6, appName: 'Notes', focusedRole: 'AXScrollArea', timestampMs: 1_700_000_025_120 },
    { type: 'scroll', x: 500, y: 500, deltaY: -3, appName: 'Notes', focusedRole: 'AXScrollArea', timestampMs: 1_700_000_025_180 },
  ];
  const normRes = spawnSync(
    guestAgentBin,
    ['--check-trajectory-sanitize', JSON.stringify({ inputs: normalInputs })],
    { encoding: 'utf8' },
  );
  assert.equal(normRes.status, 0, `normal sanitize failed: ${normRes.stdout} ${normRes.stderr}`);
  assert.ok(!normRes.stdout.includes('plain-typed-secret-never-stored'), 'Ordinary typed plaintext MUST NEVER appear');
  const normJson = JSON.parse(normRes.stdout.trim());
  const kinds = normJson.events.map((e) => e.kind);
  assert.deepEqual(kinds, [
    'app_switch',
    'type_summary',
    'hotkey',
    'hotkey',
    'click',
    'drag',
    'double_click',
    'right_click',
    'scroll',
  ]);
  assert.equal(normJson.events[1].charCount, 5);
  assert.equal(normJson.events[1].summary, '输入 5 个字符');
  assert.equal(normJson.events[2].hotkey, 'Cmd+S');
  assert.equal(normJson.events[3].hotkey, 'Return');
  assert.equal(normJson.events[4].targetLabel, '保存');
  assert.deepEqual(normJson.events[5].point, { x: 200, y: 200 });
  assert.deepEqual(normJson.events[5].toPoint, { x: 220, y: 200 });
  assert.equal(normJson.events[6].targetLabel, '报告.pdf');
  assert.equal(normJson.events[7].targetLabel, '文件夹');
});
