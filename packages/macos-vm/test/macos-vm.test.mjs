import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GUEST_CERT_FILENAME,
  buildAgentGuideMarkdown,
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
const bpBin = process.env.BATONPASS_BP_BIN
  ? path.resolve(process.env.BATONPASS_BP_BIN)
  : path.join(guestToolsDir, 'bp');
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

test('Stage 5A Turbo Core: batonpass-clone --scan, --hash-batch, --clone-batch, --diff, --cas-seal, --diff-manifest, --daemon (#297)', { skip: !isDarwinArm64 }, async () => {
  const splitNul = (buf) => {
    const str = buf.toString('utf8');
    if (str.length === 0) return [];
    assert.equal(str.charCodeAt(str.length - 1), 0, 'NUL-delimited output must end with NUL byte');
    return str.slice(0, -1).split('\0');
  };

  const splitTabsLimit = (s, maxFields) => {
    const out = [];
    let start = 0;
    while (out.length + 1 < maxFields) {
      const idx = s.indexOf('\t', start);
      if (idx === -1) break;
      out.push(s.slice(start, idx));
      start = idx + 1;
    }
    out.push(s.slice(start));
    return out;
  };

  const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-turbo-clone-'));
  try {
    const liveDir = path.join(tmp, 'live');
    fs.mkdirSync(path.join(liveDir, 'nested', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(liveDir, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(liveDir, 'nested', '.GIT'), { recursive: true });
    fs.writeFileSync(path.join(liveDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(liveDir, 'nested', '.GIT', 'config'), '[core]\n');

    // Regular files including executable, read-only, empty, spaces/tabs/newlines/Unicode, and 32 KiB payload
    const fileSpecs = [
      { rel: '.gitignore', data: Buffer.from('node_modules/\n'), mode: 0o644 },
      { rel: 'empty.txt', data: Buffer.alloc(0), mode: 0o644 },
      { rel: 'run.sh', data: Buffer.from('#!/bin/sh\necho ok\n'), mode: 0o755 },
      { rel: 'readonly.txt', data: Buffer.from('immutable-ish'), mode: 0o444 },
      { rel: 'nested/中文 名称\twith\nnewline.txt', data: Buffer.from('unicode-binary-safe-content'), mode: 0o640 },
      { rel: 'nested/sub/big32k.bin', data: Buffer.alloc(32768, 0x41), mode: 0o644 },
    ];
    for (const f of fileSpecs) {
      const abs = path.join(liveDir, f.rel);
      fs.writeFileSync(abs, f.data);
      fs.chmodSync(abs, f.mode);
    }
    // Internal symlink (including target with space/tab)
    fs.symlinkSync('../run.sh', path.join(liveDir, 'nested', 'link-to-run'));

    // 1. `--scan`: exact field-by-field parity with lstatSync({ bigint: true }) + `.git`/`.GIT` skip
    const scanOut = execFileSync(cloneBin, ['--scan', liveDir]);
    const tokens = splitNul(scanOut);
    const scannedFiles = new Map();
    const scannedLinks = new Map();
    let summary = null;
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t.startsWith('F\t')) {
        const parts = splitTabsLimit(t, 10);
        assert.equal(parts.length, 10);
        scannedFiles.set(parts[9], {
          dev: BigInt(parts[1]),
          ino: BigInt(parts[2]),
          size: BigInt(parts[3]),
          mode: parseInt(parts[4], 8),
          mtimeSec: BigInt(parts[5]),
          mtimeNsec: BigInt(parts[6]),
          ctimeSec: BigInt(parts[7]),
          ctimeNsec: BigInt(parts[8]),
        });
      } else if (t.startsWith('L\t')) {
        const parts = splitTabsLimit(t, 3);
        assert.equal(parts.length, 3);
        const target = tokens[++i];
        assert.notEqual(target, undefined);
        scannedLinks.set(parts[2], { mode: parseInt(parts[1], 8), target });
      } else if (t.startsWith('S\t')) {
        const parts = t.split('\t');
        assert.equal(parts.length, 5);
        summary = {
          fileCount: Number(parts[1]),
          totalBytes: Number(parts[2]),
          nowSec: BigInt(parts[3]),
          nowNsec: BigInt(parts[4]),
        };
      } else {
        assert.fail(`Unexpected --scan record: ${t}`);
      }
    }

    assert.equal(scannedFiles.size, fileSpecs.length);
    assert.equal(scannedLinks.size, 1);
    for (const rel of [...scannedFiles.keys(), ...scannedLinks.keys()]) {
      assert.ok(!rel.toLowerCase().split('/').includes('.git'), `Must skip .git/.GIT: ${rel}`);
    }
    assert.ok(scannedFiles.has('.gitignore'), '.gitignore must NOT be skipped');

    let expectedBytes = 0;
    for (const f of fileSpecs) {
      const got = scannedFiles.get(f.rel);
      assert.ok(got, `Missing scanned file: ${f.rel}`);
      const st = fs.lstatSync(path.join(liveDir, f.rel), { bigint: true });
      assert.equal(got.dev, st.dev, `dev mismatch for ${f.rel}`);
      assert.equal(got.ino, st.ino, `ino mismatch for ${f.rel}`);
      assert.equal(got.size, st.size, `size mismatch for ${f.rel}`);
      assert.equal(got.mode, Number(st.mode & 0o7777n), `mode mismatch for ${f.rel}`);
      assert.equal(got.mtimeSec, st.mtimeNs / 1_000_000_000n, `mtimeSec mismatch for ${f.rel}`);
      assert.equal(got.mtimeNsec, st.mtimeNs % 1_000_000_000n, `mtimeNsec mismatch for ${f.rel}`);
      assert.equal(got.ctimeSec, st.ctimeNs / 1_000_000_000n, `ctimeSec mismatch for ${f.rel}`);
      assert.equal(got.ctimeNsec, st.ctimeNs % 1_000_000_000n, `ctimeNsec mismatch for ${f.rel}`);
      expectedBytes += f.data.length;
    }
    const linkInfo = scannedLinks.get('nested/link-to-run');
    assert.ok(linkInfo);
    assert.equal(linkInfo.target, '../run.sh');
    assert.ok(summary);
    assert.equal(summary.fileCount, fileSpecs.length + 1);
    assert.equal(summary.totalBytes, expectedBytes);
    assert.ok(summary.nowSec > 1_700_000_000n);

    // Fail-closed on top-level symlink directory
    const symRoot = path.join(tmp, 'live-sym');
    fs.symlinkSync(liveDir, symRoot);
    const badScan = spawnSync(cloneBin, ['--scan', symRoot], { encoding: 'utf8' });
    assert.notEqual(badScan.status, 0, '--scan MUST reject symlink rootDir (O_NOFOLLOW)');

    // 2. `--hash-batch`: regular + empty + symlink(O_NOFOLLOW) + dir + missing
    const hashInput = Buffer.from(
      [
        path.join(liveDir, 'run.sh'),
        path.join(liveDir, 'empty.txt'),
        path.join(liveDir, 'nested', 'link-to-run'),
        path.join(liveDir, 'nested'),
        path.join(liveDir, 'does-not-exist'),
      ].join('\0') + '\0',
      'utf8',
    );
    const hashOut = splitNul(execFileSync(cloneBin, ['--hash-batch'], { input: hashInput }));
    assert.equal(hashOut.length, 5);
    assert.equal(hashOut[0], `H\t${sha256Hex(fileSpecs[2].data)}\t${fileSpecs[2].data.length}`);
    assert.equal(hashOut[1], `H\t${sha256Hex(Buffer.alloc(0))}\t0`);
    assert.match(hashOut[2], /^E\t\d+$/, 'Symlink must fail O_NOFOLLOW in --hash-batch');
    assert.match(hashOut[3], /^E\t\d+$/, 'Directory must fail S_ISREG in --hash-batch');
    assert.match(hashOut[4], /^E\t\d+$/, 'Missing file must return E\\t<errno>');

    // 3. `--clone-batch` & `--clone-batch --skip-existing`
    const batchDstDir = path.join(tmp, 'batch-dst');
    fs.mkdirSync(batchDstDir);
    const clonePairs1 = Buffer.from(
      [
        path.join(liveDir, 'run.sh'),
        path.join(batchDstDir, 'run.sh'),
        path.join(liveDir, 'nested', 'link-to-run'),
        path.join(batchDstDir, 'refused-link'),
      ].join('\0') + '\0',
      'utf8',
    );
    const cloneRes1 = splitNul(execFileSync(cloneBin, ['--clone-batch'], { input: clonePairs1 }));
    assert.equal(cloneRes1[0], 'OK');
    assert.match(cloneRes1[1], /^ERR\t\d+$/, 'Top-level symlink src MUST be refused in --clone-batch');
    assert.equal(fs.existsSync(path.join(batchDstDir, 'refused-link')), false);

    const clonePairs2 = Buffer.from(
      [
        path.join(liveDir, 'run.sh'),
        path.join(batchDstDir, 'run.sh'),
        path.join(liveDir, 'empty.txt'),
        path.join(batchDstDir, 'empty.txt'),
      ].join('\0') + '\0',
      'utf8',
    );
    const cloneResNoSkip = splitNul(execFileSync(cloneBin, ['--clone-batch'], { input: clonePairs2 }));
    assert.match(cloneResNoSkip[0], /^ERR\t17$/, 'Existing dst without --skip-existing must return EEXIST (17)');
    assert.equal(cloneResNoSkip[1], 'OK');

    const cloneResSkip = splitNul(execFileSync(cloneBin, ['--clone-batch', '--skip-existing'], { input: clonePairs2 }));
    assert.deepEqual(cloneResSkip, ['EXISTS', 'EXISTS']);

    // 4. `--diff` & `--diff --strict-hash` with APFS F_LOG2PHYS_EXT CoW detection
    const snapMat = path.join(tmp, 'snap-mat');
    execFileSync(cloneBin, [liveDir, snapMat]);
    assert.deepEqual(splitNul(execFileSync(cloneBin, ['--diff', liveDir, snapMat])), ['END']);

    // Mutate `.git` -> MUST be ignored by `--diff`
    fs.writeFileSync(path.join(liveDir, '.git', 'HEAD'), 'ref: refs/heads/other\n');
    assert.deepEqual(splitNul(execFileSync(cloneBin, ['--diff', liveDir, snapMat])), ['END']);

    // Rewrite `run.sh` with IDENTICAL bytes on a brand-new inode (different physical block, same content)
    // F_LOG2PHYS_EXT diverges -> falls back to CC_SHA256 -> MUST NOT false-positive as modified!
    const tmpRewrite = path.join(tmp, 'run-rewrite.sh');
    fs.writeFileSync(tmpRewrite, fileSpecs[2].data, { mode: 0o755 });
    fs.renameSync(tmpRewrite, path.join(liveDir, 'run.sh'));
    assert.deepEqual(splitNul(execFileSync(cloneBin, ['--diff', liveDir, snapMat])), ['END']);

    // In-place 1-byte CoW overwrite in middle of 32 KiB file (offset 16384, SAME exact size!)
    const bigPath = path.join(liveDir, 'nested', 'sub', 'big32k.bin');
    const bigFd = fs.openSync(bigPath, 'r+');
    fs.writeSync(bigFd, Buffer.from([0x5a]), 0, 1, 16384);
    fs.closeSync(bigFd);
    // Add one file, delete one file, retarget symlink
    fs.writeFileSync(path.join(liveDir, 'added.txt'), 'new-file');
    fs.unlinkSync(path.join(liveDir, 'readonly.txt'));
    fs.unlinkSync(path.join(liveDir, 'nested', 'link-to-run'));
    fs.symlinkSync('../empty.txt', path.join(liveDir, 'nested', 'link-to-run'));

    const expectedDiff = [
      'A\tadded.txt',
      'M\tnested/link-to-run',
      'M\tnested/sub/big32k.bin',
      'D\treadonly.txt',
      'END',
    ];
    assert.deepEqual(splitNul(execFileSync(cloneBin, ['--diff', liveDir, snapMat])), expectedDiff);
    assert.deepEqual(splitNul(execFileSync(cloneBin, ['--diff', liveDir, snapMat, '--strict-hash'])), expectedDiff);

    // 5. `--cas-seal` (cold -> incremental 0-mod reuse -> 1-mod reuse -> racy guard) & `--diff-manifest`
    const objDir = path.join(tmp, '_objects');
    const m1 = path.join(tmp, 'm1.nul');
    await new Promise((r) => setTimeout(r, 25));

    const seal1 = splitNul(execFileSync(cloneBin, ['--cas-seal', liveDir, objDir, '-', m1]));
    assert.equal(seal1.length, 1);
    const s1Parts = seal1[0].split('\t');
    assert.equal(s1Parts[0], 'S');
    assert.equal(Number(s1Parts[1]), 7); // 6 regular files + 1 symlink
    assert.equal(Number(s1Parts[3]), 0); // reusedCount = 0 on cold seal
    assert.equal(Number(s1Parts[4]), 6); // clonedCount = 6 unique blobs
    assert.equal(s1Parts[5], 'apfs_clonefile');
    assert.equal(fs.lstatSync(m1).mode & 0o777, 0o600, 'Manifest must be written with 0600 permissions');

    // Verify CAS blob is 0400 read-only & content matches SHA-256
    const addedSha = sha256Hex(Buffer.from('new-file'));
    const addedBlob = path.join(objDir, addedSha.slice(0, 2), addedSha);
    assert.equal(fs.lstatSync(addedBlob).mode & 0o777, 0o400, 'CAS blob must be 0400 immutable');
    assert.equal(fs.readFileSync(addedBlob, 'utf8'), 'new-file');

    // Wait > 20ms so all existing ctimes are strictly < m1.snapStart - 10ms? Wait:
    // files were written BEFORE m1.snapStart - 25ms, so they are already non-racy!
    const m2 = path.join(tmp, 'm2.nul');
    const seal2 = splitNul(execFileSync(cloneBin, ['--cas-seal', liveDir, objDir, m1, m2]))[0].split('\t');
    assert.equal(Number(seal2[3]), 6, 'All 6 unchanged non-racy files MUST be reused (0 open/read/clonefile)');
    assert.equal(Number(seal2[4]), 0, 'Zero new blobs cloned when nothing changed');

    // `--diff-manifest` against clean liveDir -> END
    assert.deepEqual(splitNul(execFileSync(cloneBin, ['--diff-manifest', liveDir, m2, objDir])), ['END']);
    assert.deepEqual(splitNul(execFileSync(cloneBin, ['--diff-manifest', liveDir, m2, objDir, '--strict-hash'])), ['END']);

    // Modify 1 file (same length!) -> incremental seal reuses 5 & clones 1; `--diff-manifest` detects M
    fs.writeFileSync(path.join(liveDir, 'added.txt'), 'NEW-FILE');
    const m3 = path.join(tmp, 'm3.nul');
    const seal3 = splitNul(execFileSync(cloneBin, ['--cas-seal', liveDir, objDir, m2, m3]))[0].split('\t');
    assert.equal(Number(seal3[3]), 5, 'Incremental seal MUST reuse 5 unchanged files');
    assert.equal(Number(seal3[4]), 1, 'Incremental seal MUST clone only the 1 modified file');
    assert.deepEqual(
      splitNul(execFileSync(cloneBin, ['--diff-manifest', liveDir, m2, objDir])),
      ['M\tadded.txt', 'END'],
    );

    // Racy-window guard test: rewrite manifest header snapStart to match file's exact ctime (within 10ms window),
    // verify `--cas-seal` refuses stale reuse (reusedCount < 6) and re-hashes safely!
    const m3Raw = fs.readFileSync(m3, 'utf8');
    const addedSt = fs.lstatSync(path.join(liveDir, 'added.txt'), { bigint: true });
    const cSec = addedSt.ctimeNs / 1_000_000_000n;
    const cNsec = addedSt.ctimeNs % 1_000_000_000n;
    const firstNul = m3Raw.indexOf('\0');
    const racyManifest = path.join(tmp, 'm-racy.nul');
    fs.writeFileSync(racyManifest, `V1\t${cSec}\t${cNsec}${m3Raw.slice(firstNul)}`, 'utf8');
    const m4 = path.join(tmp, 'm4.nul');
    const sealRacy = splitNul(execFileSync(cloneBin, ['--cas-seal', liveDir, objDir, racyManifest, m4]))[0].split('\t');
    assert.ok(Number(sealRacy[3]) <= 5, `Racy file at exact snapStart MUST NOT be blindly reused (got reused=${sealRacy[3]})`);

    // Missing blob guard: unlink one CAS blob and verify incremental seal re-materializes it instead of reusing broken ref
    fs.chmodSync(addedBlob, 0o600);
    fs.unlinkSync(addedBlob);
    fs.writeFileSync(path.join(liveDir, 'added.txt'), 'new-file'); // restore original bytes
    await new Promise((r) => setTimeout(r, 25));
    const m5 = path.join(tmp, 'm5.nul');
    execFileSync(cloneBin, ['--cas-seal', liveDir, objDir, m1, m5]);
    assert.ok(fs.existsSync(addedBlob), 'Missing CAS blob MUST be re-sealed, never blindly reused');

    // 6. `--daemon`: sequential multi-command framing + error recovery + QUIT + stdin EOF clean exit
    const spawnDaemon = () => {
      const proc = spawn(cloneBin, ['--daemon'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let rxBuf = Buffer.alloc(0);
      const waiters = [];
      const tryDeliver = () => {
        while (waiters.length > 0) {
          const nl = rxBuf.indexOf(0x0a);
          if (nl === -1) return;
          const hdr = rxBuf.subarray(0, nl).toString('utf8');
          const tab = hdr.indexOf('\t');
          const status = hdr.slice(0, tab);
          const bodyLen = Number(hdr.slice(tab + 1));
          if (rxBuf.length < nl + 1 + bodyLen) return;
          const body = Buffer.from(rxBuf.subarray(nl + 1, nl + 1 + bodyLen));
          rxBuf = rxBuf.subarray(nl + 1 + bodyLen);
          waiters.shift().resolve({ status, body });
        }
      };
      proc.stdout.on('data', (chunk) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        tryDeliver();
      });
      const call = (cmd, args = []) =>
        new Promise((resolve, reject) => {
          waiters.push({ resolve, reject });
          const frame = Buffer.concat(
            [cmd, String(args.length), ...args].map((s) => Buffer.from(`${s}\0`, 'utf8')),
          );
          proc.stdin.write(frame);
        });
      return { proc, call };
    };

    const d1 = spawnDaemon();
    const rScan = await d1.call('SCAN', [liveDir]);
    assert.equal(rScan.status, 'OK');
    assert.ok(splitNul(rScan.body).some((line) => line.startsWith('S\t7\t')));

    const rDiffM = await d1.call('DIFF_MANIFEST', [liveDir, m5, objDir]);
    assert.equal(rDiffM.status, 'OK');
    assert.deepEqual(splitNul(rDiffM.body), ['END']);

    const rDiff = await d1.call('DIFF', [liveDir, snapMat]);
    assert.equal(rDiff.status, 'OK');
    assert.ok(splitNul(rDiff.body).includes('A\tadded.txt'));

    const rHash = await d1.call('HASH_BATCH', [path.join(liveDir, 'added.txt'), path.join(liveDir, 'missing')]);
    assert.equal(rHash.status, 'OK');
    const rHashLines = splitNul(rHash.body);
    assert.equal(rHashLines[0], `H\t${addedSha}\t8`);
    assert.match(rHashLines[1], /^E\t\d+$/);

    const dCloneDst = path.join(tmp, 'daemon-cloned.txt');
    const rClone1 = await d1.call('CLONE_BATCH', ['--skip-existing', path.join(liveDir, 'added.txt'), dCloneDst]);
    assert.equal(rClone1.status, 'OK');
    assert.deepEqual(splitNul(rClone1.body), ['OK']);
    const rClone2 = await d1.call('CLONE_BATCH', ['--skip-existing', path.join(liveDir, 'added.txt'), dCloneDst]);
    assert.equal(rClone2.status, 'OK');
    assert.deepEqual(splitNul(rClone2.body), ['EXISTS']);

    const m6 = path.join(tmp, 'm6.nul');
    const rSeal = await d1.call('CAS_SEAL', [liveDir, objDir, m5, m6]);
    assert.equal(rSeal.status, 'OK');
    assert.match(splitNul(rSeal.body)[0], /^S\t7\t/);

    // Unknown command returns ERR without crashing daemon; subsequent SCAN still returns OK!
    const rErr = await d1.call('BOGUS_CMD', []);
    assert.equal(rErr.status, 'ERR');
    assert.match(rErr.body.toString('utf8'), /unknown daemon command/);
    const rAfterErr = await d1.call('SCAN', [liveDir]);
    assert.equal(rAfterErr.status, 'OK');

    const rQuit = await d1.call('QUIT', []);
    assert.equal(rQuit.status, 'OK');
    assert.equal(rQuit.body.length, 0);
    const exitCode1 = await new Promise((resolve) => d1.proc.once('exit', (code) => resolve(code)));
    assert.equal(exitCode1, 0, '--daemon QUIT must exit 0');

    // Second daemon: closing stdin (EOF) without QUIT must cleanly exit 0 (zero orphan processes)
    const d2 = spawnDaemon();
    const rProbe = await d2.call('SCAN', [liveDir]);
    assert.equal(rProbe.status, 'OK');
    d2.proc.stdin.end();
    const exitCode2 = await new Promise((resolve) => d2.proc.once('exit', (code) => resolve(code)));
    assert.equal(exitCode2, 0, '--daemon stdin EOF must exit 0 immediately');
  } finally {
    // Make 0400 CAS blobs writable before recursive cleanup
    try {
      const objRoot = path.join(tmp, '_objects');
      if (fs.existsSync(objRoot)) {
        for (const shard of fs.readdirSync(objRoot)) {
          const sp = path.join(objRoot, shard);
          if (fs.lstatSync(sp).isDirectory()) {
            for (const f of fs.readdirSync(sp)) {
              try { fs.chmodSync(path.join(sp, f), 0o600); } catch {}
            }
          }
        }
      }
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 5A Turbo-v2: --diff-paths, daemon 4-slot LRU ManifestCache, and >=256-file bulk _objects/ index (#302)', { skip: !isDarwinArm64 }, async () => {
  const splitNul = (buf) => {
    const str = buf.toString('utf8');
    if (str.length === 0) return [];
    assert.equal(str.charCodeAt(str.length - 1), 0, 'NUL-delimited output must end with NUL byte');
    return str.slice(0, -1).split('\0');
  };

  const spawnDaemon = () => {
    const proc = spawn(cloneBin, ['--daemon'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let rxBuf = Buffer.alloc(0);
    const waiters = [];
    const tryDeliver = () => {
      while (waiters.length > 0) {
        const nl = rxBuf.indexOf(0x0a);
        if (nl === -1) return;
        const hdr = rxBuf.subarray(0, nl).toString('utf8');
        const tab = hdr.indexOf('\t');
        const status = hdr.slice(0, tab);
        const bodyLen = Number(hdr.slice(tab + 1));
        if (rxBuf.length < nl + 1 + bodyLen) return;
        const body = Buffer.from(rxBuf.subarray(nl + 1, nl + 1 + bodyLen));
        rxBuf = rxBuf.subarray(nl + 1 + bodyLen);
        waiters.shift().resolve({ status, body });
      }
    };
    proc.stdout.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      tryDeliver();
    });
    const call = (cmd, args = []) =>
      new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
        const frame = Buffer.concat(
          [cmd, String(args.length), ...args].map((s) => Buffer.from(`${s}\0`, 'utf8')),
        );
        proc.stdin.write(frame);
      });
    return { proc, call };
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-turbo-v2-'));
  try {
    const liveDir = path.join(tmp, 'live');
    const objDir = path.join(tmp, '_objects');
    fs.mkdirSync(path.join(liveDir, 'dir_a', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(liveDir, 'dir_b'), { recursive: true });
    fs.mkdirSync(path.join(liveDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(liveDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    // Populate 300 unique files (>= 256 threshold to trigger bulk `_objects/` getattrlistbulk hash table!)
    for (let i = 0; i < 300; i += 1) {
      const sub = i < 150 ? 'dir_a' : 'dir_b';
      fs.writeFileSync(
        path.join(liveDir, sub, `item_${String(i).padStart(3, '0')}.txt`),
        `unique-payload-${i}-${'z'.repeat(32)}`,
      );
    }
    fs.writeFileSync(path.join(liveDir, 'dir_a', 'deep', 'nested.txt'), 'nested-v1');
    fs.symlinkSync('item_000.txt', path.join(liveDir, 'dir_a', 'link_a'));

    await new Promise((r) => setTimeout(r, 25));

    const daemon = spawnDaemon();
    try {
      // 1. Cold CAS_SEAL (301 regular files + 1 symlink = 302 entries); populates daemon LRU ManifestCache directly!
      const m1 = path.join(tmp, 'm1.nul');
      const rSeal1 = await daemon.call('CAS_SEAL', [liveDir, objDir, '-', m1]);
      assert.equal(rSeal1.status, 'OK');
      const s1 = splitNul(rSeal1.body)[0].split('\t');
      assert.equal(Number(s1[1]), 302);
      assert.equal(Number(s1[3]), 0);
      assert.equal(Number(s1[4]), 301);

      await new Promise((r) => setTimeout(r, 25));

      // 2. Bulk `_objects/` index (>= 256 files):
      //    - Modify 2 files (one different length, one same-length overwrite)
      //    - Unlink 1 existing CAS blob to prove ObjIndex catches missing blob & re-seals instead of stale reuse
      const mod1Rel = 'dir_a/item_010.txt';
      const mod2Rel = 'dir_b/item_200.txt';
      const unlinkedRel = 'dir_a/item_005.txt';
      const unlinkedContent = fs.readFileSync(path.join(liveDir, unlinkedRel));
      const unlinkedSha = crypto.createHash('sha256').update(unlinkedContent).digest('hex');
      const unlinkedBlob = path.join(objDir, unlinkedSha.slice(0, 2), unlinkedSha);
      assert.ok(fs.existsSync(unlinkedBlob));
      fs.chmodSync(unlinkedBlob, 0o600);
      fs.unlinkSync(unlinkedBlob);

      // Plant a stray symlink inside an existing shard dir -> ObjIndex MUST ignore non-VREG entries
      const bogusSha = 'f'.repeat(64);
      fs.mkdirSync(path.join(objDir, 'ff'), { recursive: true });
      fs.symlinkSync('/etc/hosts', path.join(objDir, 'ff', bogusSha));

      const origMod2 = fs.readFileSync(path.join(liveDir, mod2Rel), 'utf8');
      fs.writeFileSync(path.join(liveDir, mod1Rel), 'modified-longer-content-v2');
      fs.writeFileSync(path.join(liveDir, mod2Rel), 'X' + origMod2.slice(1)); // exact same length

      const m2 = path.join(tmp, 'm2.nul');
      const rSeal2 = await daemon.call('CAS_SEAL', [liveDir, objDir, m1, m2]);
      assert.equal(rSeal2.status, 'OK', `Bulk CAS_SEAL failed: ${rSeal2.body.toString('utf8')}`);
      const s2 = splitNul(rSeal2.body)[0].split('\t');
      assert.equal(Number(s2[1]), 302);
      assert.equal(Number(s2[3]), 298, 'Should reuse 298/301 unchanged non-racy files via bulk ObjIndex');
      assert.equal(Number(s2[4]), 3, 'Should clone 2 modified + 1 re-sealed missing blob');
      assert.ok(fs.existsSync(unlinkedBlob), 'Deleted CAS blob must be re-sealed');
      assert.equal(fs.lstatSync(unlinkedBlob).mode & 0o777, 0o400);

      // 3. DIFF_PATHS (daemon + CLI): A, M, D, U, symlink, same-content rewrite, `.git` ignore, FULL escalations
      fs.writeFileSync(path.join(liveDir, 'dir_b', 'brand_new.txt'), 'added');
      fs.unlinkSync(path.join(liveDir, 'dir_b', 'item_250.txt'));
      fs.unlinkSync(path.join(liveDir, 'dir_a', 'link_a'));
      fs.symlinkSync('item_001.txt', path.join(liveDir, 'dir_a', 'link_a'));
      // Rewrite item_020 with IDENTICAL bytes on a new inode -> must report U (not M!)
      const sameRel = 'dir_a/item_020.txt';
      const sameData = fs.readFileSync(path.join(liveDir, sameRel));
      const sameTmp = path.join(tmp, 'same-rewrite.txt');
      fs.writeFileSync(sameTmp, sameData);
      fs.renameSync(sameTmp, path.join(liveDir, sameRel));

      const rDp1 = await daemon.call('DIFF_PATHS', [
        liveDir,
        m1,
        objDir,
        'dir_b/brand_new.txt',
        mod1Rel,
        mod2Rel,
        'dir_b/item_250.txt',
        'dir_a/item_000.txt',
        sameRel,
        'dir_a/link_a',
        'nonexistent/both.txt',
        '.git/HEAD',
        'dir_a/.GIT/config',
      ]);
      assert.equal(rDp1.status, 'OK', `DIFF_PATHS failed: ${rDp1.body.toString('utf8')}`);
      assert.deepEqual(splitNul(rDp1.body), [
        'A\tdir_b/brand_new.txt',
        `M\t${mod1Rel}`,
        `M\t${mod2Rel}`,
        'D\tdir_b/item_250.txt',
        'U\tdir_a/item_000.txt',
        `U\t${sameRel}`,
        'M\tdir_a/link_a',
        'U\tnonexistent/both.txt',
        'END',
      ]);

      // CLI `--diff-paths` parity check
      const cliDp = splitNul(
        execFileSync(cloneBin, ['--diff-paths', liveDir, m1, objDir, 'dir_b/brand_new.txt', mod1Rel, 'dir_a/item_000.txt']),
      );
      assert.deepEqual(cliDp, [
        'A\tdir_b/brand_new.txt',
        `M\t${mod1Rel}`,
        'U\tdir_a/item_000.txt',
        'END',
      ]);

      // Escalation to FULL: (a) existing live directory, (b) deleted directory present as prefix in manifest, (c) symlink ancestor
      const rFullDir = await daemon.call('DIFF_PATHS', [liveDir, m1, objDir, 'dir_a']);
      assert.equal(rFullDir.status, 'OK');
      assert.deepEqual(splitNul(rFullDir.body), ['FULL', 'END']);

      fs.rmSync(path.join(liveDir, 'dir_a', 'deep'), { recursive: true, force: true });
      const rFullDelDir = await daemon.call('DIFF_PATHS', [liveDir, m1, objDir, 'dir_a/deep']);
      assert.equal(rFullDelDir.status, 'OK');
      assert.deepEqual(splitNul(rFullDelDir.body), ['FULL', 'END']);

      fs.symlinkSync('dir_b', path.join(liveDir, 'sym_parent'));
      const rFullSym = await daemon.call('DIFF_PATHS', [liveDir, m1, objDir, 'sym_parent/item_200.txt']);
      assert.equal(rFullSym.status, 'OK');
      assert.deepEqual(splitNul(rFullSym.body), ['FULL', 'END']);

      // Unsafe paths (`..` / leading `/`) MUST be rejected fail-closed (ERR / non-zero exit)
      const rUnsafe1 = await daemon.call('DIFF_PATHS', [liveDir, m1, objDir, '../escape']);
      assert.equal(rUnsafe1.status, 'ERR');
      const rUnsafe2 = await daemon.call('DIFF_PATHS', [liveDir, m1, objDir, '/etc/passwd']);
      assert.equal(rUnsafe2.status, 'ERR');
      const cliUnsafe = spawnSync(cloneBin, ['--diff-paths', liveDir, m1, objDir, 'dir_a/../dir_b/item_200.txt'], { encoding: 'utf8' });
      assert.notEqual(cliUnsafe.status, 0);

      // 4. Daemon 4-slot LRU ManifestCache eviction & invalidation on disk update/delete
      const extraManifests = [];
      for (let k = 3; k <= 7; k += 1) {
        const mk = path.join(tmp, `m${k}.nul`);
        const rs = await daemon.call('CAS_SEAL', [liveDir, objDir, m2, mk]);
        assert.equal(rs.status, 'OK');
        extraManifests.push(mk);
      }
      // Query evicted m1 again -> cleanly reloads from disk and works
      const rEvicted = await daemon.call('DIFF_PATHS', [liveDir, m1, objDir, mod1Rel]);
      assert.equal(rEvicted.status, 'OK');
      assert.deepEqual(splitNul(rEvicted.body), [`M\t${mod1Rel}`, 'END']);

      // Overwrite m7 on disk with m1 content -> stat change invalidates cache immediately!
      const m7 = extraManifests[extraManifests.length - 1];
      const beforeReplace = await daemon.call('DIFF_PATHS', [liveDir, m7, objDir, mod1Rel]);
      assert.deepEqual(splitNul(beforeReplace.body), [`U\t${mod1Rel}`, 'END']);
      fs.copyFileSync(m1, m7); // new content + size/mtime
      const afterReplace = await daemon.call('DIFF_PATHS', [liveDir, m7, objDir, mod1Rel]);
      assert.deepEqual(splitNul(afterReplace.body), [`M\t${mod1Rel}`, 'END']);

      // Unlink m7 -> cache MUST fail-closed (never serve deleted manifest)
      fs.unlinkSync(m7);
      const afterDelete = await daemon.call('DIFF_PATHS', [liveDir, m7, objDir, mod1Rel]);
      assert.equal(afterDelete.status, 'ERR');

      const rQuit = await daemon.call('QUIT', []);
      assert.equal(rQuit.status, 'OK');
      const code = await new Promise((resolve) => daemon.proc.once('exit', (c) => resolve(c)));
      assert.equal(code, 0);
    } finally {
      try { daemon.proc.kill('SIGKILL'); } catch {}
    }
  } finally {
    try {
      const objRoot = path.join(tmp, '_objects');
      if (fs.existsSync(objRoot)) {
        for (const shard of fs.readdirSync(objRoot)) {
          const sp = path.join(objRoot, shard);
          if (fs.lstatSync(sp).isDirectory()) {
            for (const f of fs.readdirSync(sp)) {
              const fp = path.join(sp, f);
              try {
                if (!fs.lstatSync(fp).isSymbolicLink()) fs.chmodSync(fp, 0o600);
              } catch {}
            }
          }
        }
      }
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 5B: AgentOverlayUpdate actionPhase whitelist, visual badge phase contracts, and check-overlay validation (#307)', { skip: !isDarwinArm64 }, () => {
  const overlaySrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'AgentOverlayView.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const glassSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'main.swift'), 'utf8');

  // 1. Source contracts: optional actionPhase whitelist, 4 visual styles, fast interrupted fade, clean passthrough
  assert.match(overlaySrc, /static let allowedActionPhases:\s*Set<String>\s*=\s*\[/);
  assert.match(overlaySrc, /let actionPhase:\s*String\?/);
  assert.match(overlaySrc, /private let badgeDashedBorderLayer = CAShapeLayer\(\)/);
  assert.match(overlaySrc, /private func applyBadgePhaseStyle\(for size:\s*NSSize\)/);
  assert.match(overlaySrc, /case "preview":/);
  assert.match(overlaySrc, /case "dispatched":/);
  assert.match(overlaySrc, /case "observed":/);
  assert.match(overlaySrc, /case "interrupted":/);
  assert.match(overlaySrc, /badgeDashedBorderLayer\.lineDashPattern = \[4, 3\]/);
  assert.match(overlaySrc, /dispatchBlueColor/);
  assert.match(overlaySrc, /observedEmeraldColor/);
  assert.match(overlaySrc, /interruptedAmberColor/);
  assert.match(overlaySrc, /interruptedFadeSeconds/);
  assert.match(runnerSrc, /case\s+"vm\.agent_overlay":/);
  assert.match(glassSrc, /self\.overlayView\.apply\(update\)/);
  assert.match(mainSrc, /if let ap = parsedUpdate\.actionPhase \{ resp\["actionPhase"\] = ap \}/);

  // 2. Real compiled binary `batonpass-vmhost check-overlay`: all 4 allowed phases pass cleanly
  for (const phase of ['preview', 'dispatched', 'observed', 'interrupted']) {
    const payload = JSON.stringify({
      visible: true,
      nx: 0.42,
      ny: 0.36,
      kind: 'click',
      actionPhase: phase,
      badge: `Phase ${phase}`,
    });
    const res = spawnSync(vmhostBin, ['check-overlay', payload], { encoding: 'utf8' });
    assert.equal(res.status, 0, `check-overlay rejected valid actionPhase="${phase}": ${res.stdout} ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.actionPhase, phase);
    assert.equal(parsed.badge, `Phase ${phase}`);
  }

  // 3. Backwards compatibility: omitted and explicit null actionPhase succeed with actionPhase absent
  for (const compatPayload of [
    { visible: true, nx: 0.5, ny: 0.5, kind: 'move', badge: 'Legacy' },
    { visible: true, nx: 0.5, ny: 0.5, kind: 'move', actionPhase: null, badge: 'Explicit null' },
  ]) {
    const res = spawnSync(vmhostBin, ['check-overlay', JSON.stringify(compatPayload)], { encoding: 'utf8' });
    assert.equal(res.status, 0, `check-overlay failed backwards-compat payload: ${res.stdout} ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.actionPhase, undefined);
  }

  // 4. Fail-closed rejection of invalid actionPhase values (non-whitelist strings & wrong JSON types)
  const invalidPayloads = [
    { visible: true, nx: 0.5, ny: 0.5, actionPhase: 'idle' },
    { visible: true, nx: 0.5, ny: 0.5, actionPhase: 'unknown' },
    { visible: true, nx: 0.5, ny: 0.5, actionPhase: 'running' },
    { visible: true, nx: 0.5, ny: 0.5, actionPhase: '' },
    { visible: true, nx: 0.5, ny: 0.5, actionPhase: 'PREVIEW' },
    { visible: true, nx: 0.5, ny: 0.5, actionPhase: 123 },
    { visible: true, nx: 0.5, ny: 0.5, actionPhase: true },
    { visible: true, nx: 0.5, ny: 0.5, actionPhase: ['preview'] },
  ];
  for (const bad of invalidPayloads) {
    const res = spawnSync(vmhostBin, ['check-overlay', JSON.stringify(bad)], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `check-overlay MUST reject invalid actionPhase: ${JSON.stringify(bad)}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /actionPhase/);
  }
});

test('Stage 5B-UX: vm.set_dock_frame compactCard PiP mode, display-freeze ordering, click exit_process_tree, and check-dock validation (#313)', { skip: !isDarwinArm64 }, () => {
  const glassSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'main.swift'), 'utf8');

  // 1. Source contracts: compactCard PiP mode ordering & click interception
  assert.match(glassSrc, /case exitProcessTree/);
  assert.match(runnerSrc, /case \.exitProcessTree:/);
  assert.match(runnerSrc, /"action":\s*"exit_process_tree"/);
  assert.match(runnerSrc, /"compactCard":\s*nextState\.compactCard/);
  assert.match(mainSrc, /case "check-dock":/);

  // Compact card block MUST disable automaticallyReconfiguresDisplay BEFORE calling panel.setFrame
  const dockVisMatch = glassSrc.match(/private func applyDockedVisibility[\s\S]*?private func applyPinned/);
  assert.ok(dockVisMatch, 'Expected applyDockedVisibility implementation');
  const dockVisBody = dockVisMatch[0];
  const compactBranchStart = dockVisBody.indexOf('if visible && compactCard {');
  const fullBranchStart = dockVisBody.indexOf('} else if visible {');
  const hiddenBranchStart = dockVisBody.indexOf('} else {');
  assert.ok(compactBranchStart >= 0 && fullBranchStart > compactBranchStart && hiddenBranchStart > fullBranchStart);

  const compactBranch = dockVisBody.slice(compactBranchStart, fullBranchStart);
  const disableReconfigPos = compactBranch.indexOf('vmView.automaticallyReconfiguresDisplay = false');
  const compactSetFramePos = compactBranch.indexOf('panel.setFrame(rect');
  assert.ok(
    disableReconfigPos >= 0 && compactSetFramePos > disableReconfigPos,
    'compactCard MUST disable vmView.automaticallyReconfiguresDisplay BEFORE panel.setFrame',
  );
  assert.match(compactBranch, /spatialOverlayView\.setCompactMini\(true\)/);
  assert.match(compactBranch, /overlayView\.setCompactMini\(true\)/);
  assert.match(compactBranch, /viewportHudOverlay\.setCompactMini\(true\)/);
  assert.match(compactBranch, /applyHumanControlOnMain\(false,\s*notify:\s*true\)/);
  assert.match(compactBranch, /applyCompactCardChromeOnMain\(\)/);

  const fullBranch = dockVisBody.slice(fullBranchStart, hiddenBranchStart);
  const fullSetFramePos = fullBranch.indexOf('panel.setFrame(rect');
  const enableReconfigPos = fullBranch.indexOf('vmView.automaticallyReconfiguresDisplay = true');
  assert.ok(
    fullSetFramePos >= 0 && enableReconfigPos > fullSetFramePos,
    'Returning from compactCard MUST restore full panel.setFrame BEFORE re-enabling automaticallyReconfiguresDisplay',
  );
  assert.match(fullBranch, /resetCompactCardChromeOnMain\(\)/);
  assert.match(fullBranch, /spatialOverlayView\.setCompactMini\(false\)/);
  assert.match(fullBranch, /overlayView\.setCompactMini\(false\)/);
  assert.match(fullBranch, /viewportHudOverlay\.setCompactMini\(false\)/);

  // Chrome & click interception invariants
  assert.match(glassSrc, /cornerRadius = 12\.0/);
  assert.match(glassSrc, /masksToBounds = true/);
  assert.match(glassSrc, /borderWidth = 1\.5/);
  assert.match(glassSrc, /panel\.hasShadow = true/);
  assert.match(glassSrc, /onInterceptCompactCardEvent/);
  const sendEventMatch = glassSrc.match(/override func sendEvent\(_ event: NSEvent\)[\s\S]*?super\.sendEvent\(event\)/);
  assert.ok(sendEventMatch);
  assert.ok(
    sendEventMatch[0].indexOf('onInterceptCompactCardEvent') < sendEventMatch[0].indexOf('onDirectMouseInput'),
    'Compact card click interceptor MUST run before onDirectMouseInput and super.sendEvent',
  );
  assert.match(glassSrc, /private func interceptCompactCardEvent\(_ event: NSEvent\) -> Bool/);
  assert.match(glassSrc, /onHudAction\(\.exitProcessTree\)/);

  // 2. Real compiled binary `batonpass-vmhost check-dock`: valid compactCard true/false, omitted/null compat, invalid reject
  const validCompact = spawnSync(
    vmhostBin,
    ['check-dock', JSON.stringify({ docked: true, visible: true, x: 940, y: 72, width: 280, height: 180, pinnedOnTop: true, compactCard: true })],
    { encoding: 'utf8' },
  );
  assert.equal(validCompact.status, 0, `check-dock compactCard=true failed: ${validCompact.stdout} ${validCompact.stderr}`);
  const compactJson = JSON.parse(validCompact.stdout.trim());
  assert.equal(compactJson.ok, true);
  assert.equal(compactJson.docked, true);
  assert.equal(compactJson.visible, true);
  assert.equal(compactJson.compactCard, true);
  assert.equal(compactJson.rect.width, 280);
  assert.equal(compactJson.rect.height, 180);

  for (const compat of [
    { docked: true, visible: true, x: 100, y: 100, width: 1000, height: 700 },
    { docked: true, visible: true, x: 100, y: 100, width: 1000, height: 700, compactCard: null },
    { docked: true, visible: true, x: 100, y: 100, width: 1000, height: 700, compactCard: false },
  ]) {
    const res = spawnSync(vmhostBin, ['check-dock', JSON.stringify(compat)], { encoding: 'utf8' });
    assert.equal(res.status, 0, `check-dock backwards-compat payload failed: ${res.stdout} ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.compactCard, false);
  }

  for (const badVal of ['true', 1, 0, [], { enabled: true }]) {
    const res = spawnSync(
      vmhostBin,
      ['check-dock', JSON.stringify({ docked: true, visible: true, x: 100, y: 100, width: 300, height: 200, compactCard: badVal })],
      { encoding: 'utf8' },
    );
    assert.notEqual(res.status, 0, `check-dock MUST reject non-boolean compactCard=${JSON.stringify(badVal)}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /compactCard/);
  }
});

test('Stage 6A: reverse VSOCK policy, LocalBpServer, zero-dep bp CLI + bp mcp stdio round-trip, and installer bp verification (#324)', { skip: !isDarwinArm64 }, async () => {
  // 1. Source invariants across vmhost, guest-agent, and bp
  const vsockBridgeSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VsockBridge.swift'), 'utf8');
  const vmRunnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  const vsockClientSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'VsockClient.swift'), 'utf8');
  const localBpServerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'LocalBpServer.swift'), 'utf8');
  const shellRunnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'ShellRunner.swift'), 'utf8');
  const bpMainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-bp', 'main.swift'), 'utf8');

  assert.match(vsockBridgeSrc, /static let allowedGuestCallMethods: Set<String>/);
  assert.match(vsockBridgeSrc, /static let maxInFlightGuestCalls: Int = 16/);
  assert.match(vsockBridgeSrc, /sendInlineGuestErrorAsync/);
  assert.match(vsockBridgeSrc, /writeQueue\.async/);
  assert.match(vsockBridgeSrc, /func sendGuestCallReply\(/);
  assert.match(vmRunnerSrc, /case "vm\.guest_call_reply":/);
  const guestReplyBranch = vmRunnerSrc.match(/case "vm\.guest_call_reply":[\s\S]*?default:/);
  assert.ok(guestReplyBranch);
  assert.doesNotMatch(guestReplyBranch[0], /vmQueue/, 'vm.guest_call_reply MUST NEVER acquire vmQueue');

  assert.match(vsockClientSrc, /frameType == "host_reply"/);
  assert.match(vsockClientSrc, /func callHost\(/);
  assert.match(vsockClientSrc, /func sendGuestCancel\(/);
  assert.match(vsockClientSrc, /GUEST_DISCONNECTED/);

  assert.match(localBpServerSrc, /chmod\(socketPath,\s*0o600\)/);
  assert.match(localBpServerSrc, /getpeereid\(fd,\s*&peerUid,\s*&peerGid\)\s*==\s*0,\s*peerUid\s*==\s*getuid\(\)/);
  assert.match(localBpServerSrc, /MSG_PEEK \| MSG_DONTWAIT/);
  assert.match(shellRunnerSrc, /BatonPassGuest\/bin/);
  assert.match(shellRunnerSrc, /\.local\/bin/);

  // Zero external UI/AppKit/Virtualization deps in bp binary
  assert.match(bpMainSrc, /^import Darwin/m);
  assert.match(bpMainSrc, /^import Foundation/m);
  assert.doesNotMatch(bpMainSrc, /^import (?:AppKit|Cocoa|Virtualization|ScreenCaptureKit|CoreGraphics)/m);
  assert.match(bpMainSrc, /O_NOFOLLOW/);
  assert.match(bpMainSrc, /getpeereid/);

  // 2. Compiled `batonpass-vmhost check-guest-call`: exact 17-method whitelist, payload & concurrency caps
  const expectedMethods = [
    'bp.ping',
    'bp.status',
    'bp.context',
    'bp.observe',
    'bp.act',
    'bp.exec',
    'bp.ack',
    'bp.ask',
    'bp.ask_submit',
    'bp.ask_status',
    'bp.ask_cancel',
    'bp.need_human',
    'bp.tree',
    'bp.milestone',
    'bp.relay.create',
    'bp.relay.list',
    'bp.relay.inspect',
    'bp.relay.claim',
    'bp.relay.complete',
    'bp.relay.cancel',
  ];

  for (const method of expectedMethods) {
    const frame = {
      type: 'guest_call',
      guestReqId: `req-${method}`,
      method,
      params: {},
      agent: { agentId: 'dsh-1', harness: 'dsh', model: 'deepseek-4-flash', label: 'Builder' },
    };
    const res = spawnSync(vmhostBin, ['check-guest-call', JSON.stringify(frame)], { encoding: 'utf8' });
    assert.equal(res.status, 0, `check-guest-call rejected allowed method ${method}: ${res.stdout} ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.method, method);
    assert.ok(
      parsed.allowedMethodsCount === 26 ||
        (!process.env.BATONPASS_VMHOST_BIN && parsed.allowedMethodsCount === 20),
      `Expected allowedMethodsCount 26 (or 20 for frozen live bin), got ${parsed.allowedMethodsCount}`,
    );
    assert.equal(parsed.maxPayloadBytes, (method === 'bp.ask' || method === 'bp.ask_submit') ? 2 * 1024 * 1024 : 256 * 1024);
  }

  for (const disallowed of ['guest.observe', 'vm.install', 'vm.approve', 'bp.takeover', 'bp.switch_branch', 'bp.unknown']) {
    const frame = { type: 'guest_call', guestReqId: 'req-bad', method: disallowed, params: {} };
    const res = spawnSync(vmhostBin, ['--check-guest-call-policy', JSON.stringify(frame)], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `check-guest-call MUST reject disallowed method ${disallowed}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 'METHOD_NOT_ALLOWED');
  }

  // Payload caps: 256 KiB default vs 2 MiB for bp.ask
  const statusAtCap = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 'r1', method: 'bp.status', params: {} }), '--payload-bytes', String(256 * 1024)],
    { encoding: 'utf8' },
  );
  assert.equal(statusAtCap.status, 0);
  const statusOverCap = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 'r2', method: 'bp.status', params: {} }), '--payload-bytes', String(256 * 1024 + 1)],
    { encoding: 'utf8' },
  );
  assert.notEqual(statusOverCap.status, 0);
  assert.equal(JSON.parse(statusOverCap.stdout.trim()).code, 'PAYLOAD_TOO_LARGE');

  const askAtCap = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 'r3', method: 'bp.ask', params: {} }), '--payload-bytes', String(2 * 1024 * 1024)],
    { encoding: 'utf8' },
  );
  assert.equal(askAtCap.status, 0);
  const askOverCap = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 'r4', method: 'bp.ask', params: {} }), '--payload-bytes', String(2 * 1024 * 1024 + 1)],
    { encoding: 'utf8' },
  );
  assert.notEqual(askOverCap.status, 0);
  assert.equal(JSON.parse(askOverCap.stdout.trim()).code, 'PAYLOAD_TOO_LARGE');

  // Concurrency cap: max 16 in-flight
  const inFlightOk = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 'r5', method: 'bp.ping', params: {} }), '--in-flight', '15'],
    { encoding: 'utf8' },
  );
  assert.equal(inFlightOk.status, 0);
  const inFlightFull = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 'r6', method: 'bp.ping', params: {} }), '--in-flight', '16'],
    { encoding: 'utf8' },
  );
  assert.notEqual(inFlightFull.status, 0);
  assert.equal(JSON.parse(inFlightFull.stdout.trim()).code, 'TOO_MANY_IN_FLIGHT');

  // 3. Compiled `bp` binary existence, codesign identifier, & standalone commands
  assert.ok(fs.existsSync(bpBin), `Expected compiled bp binary at ${bpBin}`);
  const bpIdOut = execFileSync('/usr/bin/codesign', ['-dv', '--', bpBin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.ok(typeof bpIdOut === 'string');
  const bpIdCheck = spawnSync('/usr/bin/codesign', ['-dv', '--', bpBin], { encoding: 'utf8' });
  assert.match(bpIdCheck.stderr, /Identifier=dev\.batonpass\.bp/);

  const verRes = spawnSync(bpBin, ['--version'], { encoding: 'utf8' });
  assert.equal(verRes.status, 0);
  assert.match(verRes.stdout, /bp 0\.1\.0/);

  const guideRes = spawnSync(bpBin, ['guide'], { encoding: 'utf8' });
  assert.equal(guideRes.status, 0);
  assert.match(guideRes.stdout, /bp mcp/);
  assert.match(guideRes.stdout, /bp relay/);

  // 4. Real local `0o600` UDS mock server end-to-end round-trip for `bp` CLI + `bp mcp`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-6a-'));
  const sockPath = path.join(tmpDir, 'bp.sock');
  const capturedCalls = [];
  const fakeJpegBytes = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0xFF, 0xD9]);
  const fakeJpegB64 = fakeJpegBytes.toString('base64');

  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const req = JSON.parse(line);
      capturedCalls.push(req);

      let result = { ok: true, echoedMethod: req.method };
      if (req.method === 'bp.ping') {
        result = { ok: true, pong: true };
      } else if (req.method === 'bp.status') {
        result = {
          state: 'running',
          guestConnected: true,
          guestPermissions: { accessibility: true, screenRecording: true },
          activeApp: 'Terminal',
          sharedFolders: [{ mountName: 'Workspace', guestPath: '/Volumes/My Shared Files/Workspace', mode: 'rw' }],
          floor: { state: 'Agent', epoch: 7 },
        };
      } else if (req.method === 'bp.context') {
        result = {
          generatedAt: Date.now(),
          markdown: '# BatonPass Context\n- Floor: Agent (epoch 7)\n',
        };
      } else if (req.method === 'bp.observe') {
        result = {
          seatId: 'vm_macos',
          epoch: 7,
          screenshot: {
            mimeType: 'image/jpeg',
            base64: fakeJpegB64,
            displayWidth: 1440,
            displayHeight: 900,
            imageWidth: 800,
            imageHeight: 500,
            scale: 2,
          },
          windows: [{ windowId: 1, ownerName: 'Terminal', title: 'zsh' }],
        };
      } else if (req.method === 'bp.tree') {
        result = {
          version: 1,
          positions: { liveBranchId: 'main', liveHeadNodeId: 'node-3', controlOwner: 'Agent' },
          branches: [{ branchId: 'main', label: 'Main', status: 'active' }],
          nodes: [{ nodeId: 'node-3', seq: 3, kind: 'marker', label: 'Draft v1' }],
        };
      } else if (req.method === 'bp.ask') {
        result = { askId: 'ask-1', status: 'answered', selectedOptionId: 'opt-1', selectedOptionLabel: 'A', answeredAt: Date.now() };
      } else if (req.method === 'bp.need_human') {
        result = { askId: 'ask-2', status: 'takeover', answeredAt: Date.now() };
      } else if (req.method === 'bp.relay.create') {
        result = { batonId: 'baton-1', status: 'open', taskGoal: req.params.taskGoal };
      }
      socket.end(JSON.stringify({ ok: true, result }) + '\n');
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      fs.chmodSync(sockPath, 0o600);
      resolve();
    });
  });

  const bpEnv = {
    ...process.env,
    BATONPASS_BP_SOCK: sockPath,
    BATONPASS_AGENT_ID: 'dsh-42',
    BATONPASS_HARNESS: 'dsh',
    BATONPASS_MODEL: 'deepseek-4-flash',
    BATONPASS_AGENT_LABEL: 'Stage6A Tester',
  };

  const runBpAsync = (args, extraEnv = {}) => new Promise((resolve, reject) => {
    const child = spawn(bpBin, args, { env: { ...bpEnv, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code) => resolve({ status: code, stdout, stderr }));
  });

  let mcpChild = null;
  try {
    // 4a. bp ping + agent identity propagation
    const pingRes = await runBpAsync(['ping']);
    assert.equal(pingRes.status, 0, `bp ping failed: ${pingRes.stderr}`);
    assert.equal(JSON.parse(pingRes.stdout.trim()).pong, true);
    const pingReq = capturedCalls.at(-1);
    assert.equal(pingReq.method, 'bp.ping');
    assert.deepEqual(pingReq.agent, {
      agentId: 'dsh-42',
      harness: 'dsh',
      model: 'deepseek-4-flash',
      label: 'Stage6A Tester',
    });

    // 4b. bp status --text & bp context --markdown
    const statusText = await runBpAsync(['status', '--text']);
    assert.equal(statusText.status, 0, statusText.stderr);
    assert.match(statusText.stdout, /Floor: owner=Agent epoch=7/);
    assert.match(statusText.stdout, /Active App: Terminal/);

    const ctxMd = await runBpAsync(['context', '--markdown']);
    assert.equal(ctxMd.status, 0, ctxMd.stderr);
    assert.match(ctxMd.stdout, /# BatonPass Context/);

    // 4c. bp see --out (writes 0o600 file, omits base64 by default; preserves base64 with --include-base64; rejects symlink --out)
    const shotOut = path.join(tmpDir, 'screen.jpg');
    const seeRes = await runBpAsync(['see', '--want', 'screenshot,windows', '--max-width', '800', '--out', shotOut]);
    assert.equal(seeRes.status, 0, seeRes.stderr);
    const seeJson = JSON.parse(seeRes.stdout.trim());
    assert.equal(seeJson.screenshotPath, shotOut);
    assert.equal(seeJson.screenshot.base64, undefined, 'bp see MUST strip base64 by default');
    assert.equal(seeJson.screenshot.base64Omitted, true);
    assert.deepEqual(fs.readFileSync(shotOut), fakeJpegBytes);
    assert.equal(fs.statSync(shotOut).mode & 0o777, 0o600, 'Screenshot file MUST be 0o600');
    const seeReq = capturedCalls.at(-1);
    assert.deepEqual(seeReq.params.want, ['screenshot', 'windows']);
    assert.equal(seeReq.params.maxWidth, 800);

    const seeInc = await runBpAsync(['see', '--include-base64']);
    assert.equal(seeInc.status, 0, seeInc.stderr);
    const seeIncJson = JSON.parse(seeInc.stdout.trim());
    assert.equal(seeIncJson.screenshot.base64, fakeJpegB64);
    assert.ok(seeIncJson.screenshotPath && fs.existsSync(seeIncJson.screenshotPath));
    assert.equal(fs.statSync(seeIncJson.screenshotPath).mode & 0o777, 0o600);
    fs.rmSync(seeIncJson.screenshotPath, { force: true });

    const outTarget = path.join(tmpDir, 'do-not-clobber.txt');
    fs.writeFileSync(outTarget, 'SAFE', 'utf8');
    const outSym = path.join(tmpDir, 'sym-out.jpg');
    fs.symlinkSync(outTarget, outSym);
    const seeSym = await runBpAsync(['see', '--out', outSym]);
    assert.notEqual(seeSym.status, 0, 'bp see --out MUST refuse symlink');
    assert.equal(fs.readFileSync(outTarget, 'utf8'), 'SAFE');

    // 4d. GUI actions, exec, ack, tree, milestone
    const clickRes = await runBpAsync(['click', '120', '340', '--button', 'right', '--epoch', '7']);
    assert.equal(clickRes.status, 0, clickRes.stderr);
    assert.deepEqual(capturedCalls.at(-1).params.action, { kind: 'click', x: 120, y: 340, button: 'right' });
    assert.equal(capturedCalls.at(-1).params.epoch, 7);

    const dragRes = await runBpAsync(['drag', '10', '20', '300', '400', '--duration-ms', '250']);
    assert.equal(dragRes.status, 0, dragRes.stderr);
    assert.deepEqual(capturedCalls.at(-1).params.action, { kind: 'drag', fromX: 10, fromY: 20, toX: 300, toY: 400, durationMs: 250 });

    const scrollRes = await runBpAsync(['scroll', '50', '60', '0', '-120']);
    assert.equal(scrollRes.status, 0, scrollRes.stderr);
    assert.deepEqual(capturedCalls.at(-1).params.action, { kind: 'scroll', x: 50, y: 60, deltaX: 0, deltaY: -120 });

    const hotkeyRes = await runBpAsync(['hotkey', 's', '--mod', 'command,shift']);
    assert.equal(hotkeyRes.status, 0, hotkeyRes.stderr);
    assert.deepEqual(capturedCalls.at(-1).params.action, { kind: 'hotkey', key: 's', modifiers: ['command', 'shift'] });

    const execRes = await runBpAsync(['exec', 'echo hello', '--cwd', '/tmp', '--timeout-ms', '5000', '--epoch', '7']);
    assert.equal(execRes.status, 0, execRes.stderr);
    assert.equal(capturedCalls.at(-1).method, 'bp.exec');
    assert.equal(capturedCalls.at(-1).params.command, 'echo hello');
    assert.equal(capturedCalls.at(-1).params.cwd, '/tmp');
    assert.equal(capturedCalls.at(-1).params.timeoutMs, 5000);

    const ackRes = await runBpAsync(['ack', '--delta', '3', '--all', '--directives', 'd1,d2', '--drops', 'dr1', '--coedits', 'c1', '--rewind', 'rw1']);
    assert.equal(ackRes.status, 0, ackRes.stderr);
    assert.deepEqual(capturedCalls.at(-1).params, {
      deltaVersion: 3,
      all: true,
      ackDirectiveIds: ['d1', 'd2'],
      ackDropIds: ['dr1'],
      ackCoEditIds: ['c1'],
      ackRewindId: 'rw1',
    });

    const treeText = await runBpAsync(['tree', '--text']);
    assert.equal(treeText.status, 0, treeText.stderr);
    assert.match(treeText.stdout, /liveBranch=main/);

    const msRes = await runBpAsync(['milestone', 'Draft v1', '--note', 'Ready for review']);
    assert.equal(msRes.status, 0, msRes.stderr);
    assert.deepEqual(capturedCalls.at(-1).params, { label: 'Draft v1', note: 'Ready for review' });

    // 4e. bp ask --preview (valid PNG/JPEG/WebP magic bytes + negative SVG/symlink/oversized rejections)
    const validPngPath = path.join(tmpDir, 'preview.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x00]);
    fs.writeFileSync(validPngPath, pngBytes);
    const validWebpPath = path.join(tmpDir, 'preview.webp');
    const webpBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
    fs.writeFileSync(validWebpPath, webpBytes);

    const askRes = await runBpAsync([
      'ask', 'Pick a layout?',
      '--options', 'A,B',
      '--option', 'C',
      '--detail', 'See screenshots',
      '--preview', validPngPath,
      '--preview', shotOut,
      '--preview', validWebpPath,
      '--no-custom',
      '--timeout', '60',
    ]);
    assert.equal(askRes.status, 0, askRes.stderr);
    const askReq = capturedCalls.at(-1);
    assert.equal(askReq.method, 'bp.ask');
    assert.equal(askReq.params.question, 'Pick a layout?');
    assert.equal(askReq.params.allowCustomText, false);
    assert.equal(askReq.params.timeoutMs, 60_000);
    assert.equal(askReq.params.options.length, 3);
    assert.deepEqual(askReq.params.previews.map((p) => p.mimeType), ['image/png', 'image/jpeg', 'image/webp']);
    assert.equal(askReq.params.previews[0].base64, pngBytes.toString('base64'));

    // Reject fake SVG disguised as .png
    const fakeSvgPng = path.join(tmpDir, 'evil.png');
    fs.writeFileSync(fakeSvgPng, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const askSvg = await runBpAsync(['ask', 'Check?', '--preview', fakeSvgPng]);
    assert.notEqual(askSvg.status, 0, 'bp ask MUST reject SVG / invalid magic bytes');

    // Reject symlink preview
    const symPng = path.join(tmpDir, 'sym-preview.png');
    fs.symlinkSync(validPngPath, symPng);
    const askSym = await runBpAsync(['ask', 'Check?', '--preview', symPng]);
    assert.notEqual(askSym.status, 0, 'bp ask MUST reject symlink --preview');

    // Reject oversized preview (> 256 KiB)
    const hugePng = path.join(tmpDir, 'huge.png');
    fs.writeFileSync(hugePng, Buffer.concat([pngBytes, Buffer.alloc(256 * 1024)]));
    const askHuge = await runBpAsync(['ask', 'Check?', '--preview', hugePng]);
    assert.notEqual(askHuge.status, 0, 'bp ask MUST reject preview > 256 KiB');

    // 4f. bp need-human & bp relay create/list/inspect/claim/complete/cancel
    const nhRes = await runBpAsync(['need-human', 'Please enter 2FA', '--detail', 'Browser login', '--timeout', '120']);
    assert.equal(nhRes.status, 0, nhRes.stderr);
    assert.deepEqual(capturedCalls.at(-1).params, { reason: 'Please enter 2FA', detail: 'Browser login', timeoutMs: 120_000 });

    const relayCreate = await runBpAsync([
      'relay', 'create',
      '--goal', 'Polish tests',
      '--summary', 'Core complete',
      '--to-harness', 'claude-code',
      '--to-role', 'reviewer',
      '--to-agent', 'claude-1',
      '--artifact', '/Volumes/My Shared Files/Workspace/app.ts',
      '--constraint', 'Keep API stable',
      '--question', 'Any edge cases?',
      '--criteria', 'All unit tests pass',
      '--seal-milestone',
    ]);
    assert.equal(relayCreate.status, 0, relayCreate.stderr);
    const rcReq = capturedCalls.at(-1);
    assert.equal(rcReq.method, 'bp.relay.create');
    assert.equal(rcReq.params.taskGoal, 'Polish tests');
    assert.equal(rcReq.params.handoffSummary, 'Core complete');
    assert.deepEqual(rcReq.params.target, { harness: 'claude-code', role: 'reviewer', agentId: 'claude-1' });
    assert.deepEqual(rcReq.params.artifacts, [{ guestPath: '/Volumes/My Shared Files/Workspace/app.ts' }]);
    assert.equal(rcReq.params.sealMilestone, true);

    assert.equal((await runBpAsync(['relay', 'list', '--status', 'open', '--to-harness', 'claude-code', '--limit', '5'])).status, 0);
    assert.deepEqual(capturedCalls.at(-1).params, { status: 'open', harness: 'claude-code', limit: 5 });
    assert.equal((await runBpAsync(['relay', 'inspect', 'baton-1'])).status, 0);
    assert.deepEqual(capturedCalls.at(-1).params, { batonId: 'baton-1' });
    assert.equal((await runBpAsync(['relay', 'claim', 'baton-1', '--force'])).status, 0);
    assert.deepEqual(capturedCalls.at(-1).params, { batonId: 'baton-1', force: true });
    assert.equal((await runBpAsync(['relay', 'complete', 'baton-1', '--summary', 'All green', '--artifact', '/Volumes/My Shared Files/Workspace/out.txt'])).status, 0);
    assert.deepEqual(capturedCalls.at(-1).params, {
      batonId: 'baton-1',
      completionSummary: 'All green',
      completionArtifacts: [{ guestPath: '/Volumes/My Shared Files/Workspace/out.txt' }],
    });
    assert.equal((await runBpAsync(['relay', 'cancel', 'baton-1', '--reason', 'Superseded'])).status, 0);
    assert.deepEqual(capturedCalls.at(-1).params, { batonId: 'baton-1', reason: 'Superseded' });

    // 4g. Socket security: reject symlink bp.sock and loose-permission bp.sock
    const symSock = path.join(tmpDir, 'sym-bp.sock');
    fs.symlinkSync(sockPath, symSock);
    const symSockRes = await runBpAsync(['ping'], { BATONPASS_BP_SOCK: symSock });
    assert.notEqual(symSockRes.status, 0, 'bp MUST refuse symlink socket');

    fs.chmodSync(sockPath, 0o644);
    const looseSockRes = await runBpAsync(['ping']);
    assert.notEqual(looseSockRes.status, 0, 'bp MUST refuse non-0600 socket');
    fs.chmodSync(sockPath, 0o600);

    // 5. Real compiled `bp mcp` stdio JSON-RPC 2.0 end-to-end test
    mcpChild = spawn(bpBin, ['mcp'], { env: bpEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const mcpResponses = [];
    let mcpOutBuf = '';
    let mcpStderr = '';
    mcpChild.stdout.on('data', (chunk) => {
      mcpOutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = mcpOutBuf.indexOf('\n')) !== -1) {
        const line = mcpOutBuf.slice(0, nl).trim();
        mcpOutBuf = mcpOutBuf.slice(nl + 1);
        if (line) mcpResponses.push(JSON.parse(line));
      }
    });
    mcpChild.stderr.on('data', (d) => { mcpStderr += d.toString('utf8'); });

    const mcpRequests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bp_status', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'bp_observe', arguments: { want: ['screenshot', 'windows'] } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'bp_ask_human', arguments: { question: 'Ship Stage 6A?' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'bp_relay_create', arguments: { taskGoal: 'Verify', handoffSummary: 'Ready' } } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'forbidden_host_tool', arguments: {} } },
    ];
    for (const msg of mcpRequests) {
      mcpChild.stdin.write(JSON.stringify(msg) + '\n');
    }
    mcpChild.stdin.end();

    const mcpExit = await new Promise((resolve, reject) => {
      mcpChild.once('error', reject);
      mcpChild.once('close', resolve);
    });
    assert.equal(mcpExit, 0, `bp mcp exited non-zero (${mcpExit}): ${mcpStderr}`);
    assert.equal(mcpResponses.length, 8, `Expected exact 8 responses (notification emits 0), got ${mcpResponses.length}`);

    const byId = new Map(mcpResponses.map((r) => [r.id, r]));
    assert.equal(byId.get(1).result.serverInfo.name, 'batonpass-guest-bp');
    assert.deepEqual(byId.get(2).result, {});

    const toolNames = byId.get(3).result.tools.map((t) => t.name);
    const stage6ATools = [
      'bp_status',
      'bp_context',
      'bp_observe',
      'bp_act',
      'bp_exec',
      'bp_ack',
      'bp_ask_human',
      'bp_ask_submit',
      'bp_ask_status',
      'bp_ask_cancel',
      'bp_need_human',
      'bp_tree',
      'bp_milestone',
      'bp_relay_create',
      'bp_relay_list',
      'bp_relay_inspect',
      'bp_relay_claim',
      'bp_relay_complete',
      'bp_relay_cancel',
    ];
    const stage7Tools = [
      'bp_status',
      'bp_context',
      'bp_observe',
      'bp_act',
      'bp_exec',
      'bp_ack',
      'bp_ask_human',
      'bp_ask_submit',
      'bp_ask_status',
      'bp_ask_cancel',
      'bp_need_human',
      'bp_tree',
      'bp_tree_fork_explore',
      'bp_tree_list_slots',
      'bp_tree_compare',
      'bp_tree_propose_merge',
      'bp_tree_merge_status',
      'bp_tree_release_slot',
      'bp_milestone',
      'bp_relay_create',
      'bp_relay_list',
      'bp_relay_inspect',
      'bp_relay_claim',
      'bp_relay_complete',
      'bp_relay_cancel',
    ];
    if (toolNames.length === 25 || process.env.BATONPASS_BP_BIN || process.env.BATONPASS_VMHOST_BIN) {
      assert.deepEqual(toolNames, stage7Tools);
      assert.equal(toolNames.length, 25);
    } else {
      assert.deepEqual(toolNames, stage6ATools);
      assert.equal(toolNames.length, 19);
    }

    assert.equal(byId.get(4).result.isError, false);
    assert.equal(JSON.parse(byId.get(4).result.content[0].text).activeApp, 'Terminal');

    // bp_observe MUST return native MCP `image` content block + text block without base64
    const obsContent = byId.get(5).result.content;
    assert.equal(byId.get(5).result.isError, false);
    assert.equal(obsContent.length, 2);
    assert.equal(obsContent[0].type, 'image');
    assert.equal(obsContent[0].mimeType, 'image/jpeg');
    assert.equal(obsContent[0].data, fakeJpegB64);
    assert.equal(obsContent[1].type, 'text');
    const obsMeta = JSON.parse(obsContent[1].text);
    assert.equal(obsMeta.screenshot.base64, undefined);
    assert.equal(obsMeta.screenshot.base64InImageBlock, true);

    assert.equal(byId.get(6).result.isError, false);
    assert.equal(JSON.parse(byId.get(6).result.content[0].text).status, 'answered');

    assert.equal(byId.get(7).result.isError, false);
    assert.equal(JSON.parse(byId.get(7).result.content[0].text).batonId, 'baton-1');

    assert.equal(byId.get(8).error.code, -32602);
  } finally {
    if (mcpChild && mcpChild.exitCode === null) {
      mcpChild.kill('SIGKILL');
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. Generated AGENT_GUIDE.md & upgraded Install BatonPass Agent.command contracts
  const guideFile = path.join(guestToolsDir, 'AGENT_GUIDE.md');
  assert.ok(fs.existsSync(guideFile), `Expected AGENT_GUIDE.md at ${guideFile}`);
  const guideMd = buildAgentGuideMarkdown();
  assert.match(guideMd, /bp mcp/);
  assert.match(guideMd, /bp relay create/);
  assert.match(guideMd, /BATONPASS_HARNESS/);

  const installerSrc = buildInstallGuestAgentScript();
  const installerFile = path.join(guestToolsDir, 'Install BatonPass Agent.command');
  execFileSync('/bin/zsh', ['-n', installerFile], { stdio: 'pipe' });
  assert.match(installerSrc, /BP_LABEL="dev\.batonpass\.bp"/);
  assert.match(installerSrc, /preverify_staged_guest_binary_before_trust "\$\{BP_STAGING_BIN\}" "\$\{BP_LABEL\}"/);
  assert.match(installerSrc, /verify_staged_guest_binary "\$\{BP_STAGING_BIN\}" "\$\{BP_LABEL\}"/);
  assert.match(installerSrc, /mv -f "\$\{BP_STAGING_BIN\}" "\$\{BP_INSTALL_BIN\}"/);
  assert.match(installerSrc, /ensure_shell_path_entry "\$\{HOME\}\/\.zshrc"/);
  assert.match(installerSrc, /ensure_shell_path_entry "\$\{HOME\}\/\.zprofile"/);
  // TCC MUST remain strictly scoped to dev.batonpass.guest-agent (`${LABEL}`), NEVER bp
  const tccLines = installerSrc.split('\n').filter((l) => l.includes('tccutil'));
  assert.ok(tccLines.length >= 2);
  for (const line of tccLines) {
    assert.doesNotMatch(line, /BP_LABEL|batonpass\.bp/);
    assert.match(line, /\$\{LABEL\}/);
  }
});

test('Stage 6B: virtual audio/mic + embedded Info.plist, installer/socket fixes, async ask CLI, and Codex Appendix F non-blocking bp mcp (#329)', { skip: !isDarwinArm64 }, async () => {
  // 1. Installer & LocalBpServer real-world bug fixes
  const installerSrc = buildInstallGuestAgentScript();
  const installerFile = path.join(guestToolsDir, 'Install BatonPass Agent.command');
  assert.ok(fs.existsSync(installerFile), `Expected installer at ${installerFile}`);
  execFileSync('/bin/zsh', ['-n', installerFile], { stdio: 'pipe' });

  // Strict regression guard: ZERO unescaped backticks inside double-quoted echo "..." (or anywhere in script)
  const echoLines = installerSrc.split('\n').filter((line) => /^\s*echo\s+"/.test(line));
  assert.ok(echoLines.length > 0);
  for (const line of echoLines) {
    assert.doesNotMatch(line, /`/, `Installer echo line MUST NOT contain backticks (zsh command substitution hang): ${line}`);
  }
  assert.doesNotMatch(installerSrc, /`/, 'Install BatonPass Agent.command MUST NOT use legacy backtick command substitution');

  // Strict regression guard: no unconditional `kickstart -k` race; wait for bootout, retry bootstrap, verify bp.sock
  assert.doesNotMatch(installerSrc, /launchctl kickstart -k/, 'Installer MUST NOT run unconditional kickstart -k');
  assert.match(installerSrc, /WAIT_EXIT_TRIES/);
  assert.match(installerSrc, /BOOT_TRY/);
  assert.match(installerSrc, /grep -F "state = running"/);
  assert.match(installerSrc, /BP_SOCK_PATH="\$\{INSTALL_DIR\}\/bp\.sock"/);
  assert.match(installerSrc, /\[ -S "\$\{BP_SOCK_PATH\}" \]/);

  // Inode-safe socket unlink in LocalBpServer.swift + xattr cleanup in build-vmhost.mjs
  const localBpServerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-guest-agent', 'LocalBpServer.swift'), 'utf8');
  assert.match(localBpServerSrc, /private var boundInode: ino_t = 0/);
  assert.match(localBpServerSrc, /st\.st_ino == expectedInode/);
  const buildScriptSrc = fs.readFileSync(path.join(pkgRoot, 'scripts', 'build-vmhost.mjs'), 'utf8');
  assert.match(buildScriptSrc, /\/usr\/bin\/xattr.*'-c'/s);

  // AGENT_GUIDE.md & bp guide document async ask and dsh + bp mcp + MiniSkydive workflow
  const guideMd = buildAgentGuideMarkdown();
  assert.match(guideMd, /bp ask --async/);
  assert.match(guideMd, /bp ask-status/);
  assert.match(guideMd, /bp ask-wait/);
  assert.match(guideMd, /bp ask-cancel/);
  assert.match(guideMd, /MiniSkydive/i);
  const guideCli = spawnSync(bpBin, ['guide'], { encoding: 'utf8' });
  assert.equal(guideCli.status, 0);
  assert.match(guideCli.stdout, /bp ask --async/);
  assert.match(guideCli.stdout, /MiniSkydive/i);

  // 2. Virtual macOS full-duplex audio/mic, vmhost-info.plist embedding & entitlements.plist
  const vmhostInfoPlistPath = path.join(pkgRoot, 'vmhost-info.plist');
  assert.ok(fs.existsSync(vmhostInfoPlistPath), 'Expected packages/macos-vm/vmhost-info.plist');
  execFileSync('plutil', ['-lint', vmhostInfoPlistPath], { stdio: 'pipe' });
  const infoPlistXml = fs.readFileSync(vmhostInfoPlistPath, 'utf8');
  assert.match(infoPlistXml, /<key>CFBundleIdentifier<\/key>\s*<string>dev\.batonpass\.vmhost<\/string>/);
  assert.match(infoPlistXml, /<key>NSMicrophoneUsageDescription<\/key>/);
  assert.match(infoPlistXml, /MiniSkydive/);

  const entXml = fs.readFileSync(entitlementsPath, 'utf8');
  assert.match(entXml, /<key>com\.apple\.security\.virtualization<\/key>\s*<true\s*\/>/);
  assert.match(entXml, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\s*\/>/);

  const vmRunnerSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VmRunner.swift'), 'utf8');
  assert.match(vmRunnerSrc, /^import AVFoundation/m);
  assert.match(vmRunnerSrc, /VZVirtioSoundDeviceConfiguration/);
  assert.match(vmRunnerSrc, /VZVirtioSoundDeviceOutputStreamConfiguration/);
  assert.match(vmRunnerSrc, /VZHostAudioOutputStreamSink/);
  assert.match(vmRunnerSrc, /VZVirtioSoundDeviceInputStreamConfiguration/);
  assert.match(vmRunnerSrc, /VZHostAudioInputStreamSource/);
  assert.match(vmRunnerSrc, /AVCaptureDevice\.authorizationStatus\(for:\s*\.audio\)/);
  assert.match(vmRunnerSrc, /"audioOutputEnabled":\s*audioOutputEnabled/);
  assert.match(vmRunnerSrc, /"microphoneEnabled":\s*effectiveMicrophoneEnabled/);
  assert.match(vmRunnerSrc, /"micPermission":/);

  // Real compiled binary `batonpass-vmhost check-audio` verifies embedded __TEXT,__info_plist + sound device streams
  const audioDefault = spawnSync(vmhostBin, ['check-audio'], { encoding: 'utf8' });
  assert.equal(audioDefault.status, 0, `check-audio failed: ${audioDefault.stdout} ${audioDefault.stderr}`);
  const audioDefaultJson = JSON.parse(audioDefault.stdout.trim());
  assert.equal(audioDefaultJson.ok, true);
  assert.equal(audioDefaultJson.audioOutputEnabled, true);
  assert.equal(audioDefaultJson.requestedMicrophoneEnabled, false);
  assert.equal(audioDefaultJson.microphoneEnabled, false);
  assert.equal(audioDefaultJson.soundDeviceCount, 1);
  assert.equal(audioDefaultJson.streamCount, 1);
  assert.equal(audioDefaultJson.hasMicrophoneUsageDescription, true, 'Compiled batonpass-vmhost MUST embed NSMicrophoneUsageDescription in __TEXT,__info_plist');
  assert.equal(audioDefaultJson.bundleIdentifier, 'dev.batonpass.vmhost');
  assert.ok(['authorized', 'denied', 'restricted', 'not_determined', 'unsupported'].includes(audioDefaultJson.micPermission));

  const audioDisabled = spawnSync(vmhostBin, ['check-audio', '--disable-audio'], { encoding: 'utf8' });
  assert.equal(audioDisabled.status, 0);
  const audioDisabledJson = JSON.parse(audioDisabled.stdout.trim());
  assert.equal(audioDisabledJson.audioOutputEnabled, false);
  assert.equal(audioDisabledJson.soundDeviceCount, 0);
  assert.equal(audioDisabledJson.streamCount, 0);

  const audioMicReq = spawnSync(vmhostBin, ['check-audio', '--enable-mic'], { encoding: 'utf8' });
  assert.equal(audioMicReq.status, 0);
  const audioMicJson = JSON.parse(audioMicReq.stdout.trim());
  assert.equal(audioMicJson.requestedMicrophoneEnabled, true);
  assert.equal(audioMicJson.microphoneEnabled, audioMicJson.micPermission === 'authorized');
  assert.equal(audioMicJson.streamCount, audioMicJson.microphoneEnabled ? 2 : 1);

  const audioConflict = spawnSync(vmhostBin, ['check-audio', '--enable-mic', '--disable-mic'], { encoding: 'utf8' });
  assert.notEqual(audioConflict.status, 0, 'Contradictory --enable-mic/--disable-mic MUST fail closed');

  // 3. 20-method whitelist payload cap check for new bp.ask_submit (2 MiB) & bp.ask_status / bp.ask_cancel (256 KiB)
  const submitAt2M = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 's1', method: 'bp.ask_submit', params: {} }), '--payload-bytes', String(2 * 1024 * 1024)],
    { encoding: 'utf8' },
  );
  assert.equal(submitAt2M.status, 0);
  const submitOver2M = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 's2', method: 'bp.ask_submit', params: {} }), '--payload-bytes', String(2 * 1024 * 1024 + 1)],
    { encoding: 'utf8' },
  );
  assert.notEqual(submitOver2M.status, 0);
  assert.equal(JSON.parse(submitOver2M.stdout.trim()).code, 'PAYLOAD_TOO_LARGE');

  // 4. Real local `0o600` UDS server: Codex Appendix F non-blocking `bp mcp` concurrency + async ask CLI round-trip
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-6b-'));
  const sockPath = path.join(tmpDir, 'bp.sock');
  const recorded = [];
  let statusPollCount = 0;

  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const req = JSON.parse(line);
      recorded.push(req);

      if (req.method === 'bp.ask') {
        // Codex Appendix F: simulate slow 650ms human ask response
        setTimeout(() => {
          if (!socket.destroyed) {
            socket.end(JSON.stringify({
              ok: true,
              result: { askId: 'ask-slow-1', status: 'answered', selectedOptionId: 'opt-1', answeredAt: Date.now() },
            }) + '\n');
          }
        }, 650);
        return;
      }

      if (req.method === 'bp.ask_submit') {
        socket.end(JSON.stringify({
          ok: true,
          result: { askId: 'ask-async-1', status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 300_000 },
        }) + '\n');
        return;
      }

      if (req.method === 'bp.ask_status') {
        statusPollCount += 1;
        const done = req.params.askId === 'ask-wait-target' && statusPollCount >= 2;
        socket.end(JSON.stringify({
          ok: true,
          result: done
            ? { askId: req.params.askId, status: 'answered', response: { askId: req.params.askId, status: 'answered', selectedOptionId: 'opt-1' } }
            : { askId: req.params.askId, status: 'pending' },
        }) + '\n');
        return;
      }

      if (req.method === 'bp.ask_cancel') {
        socket.end(JSON.stringify({
          ok: true,
          result: { ok: true, askId: req.params.askId, cancelled: true },
        }) + '\n');
        return;
      }

      socket.end(JSON.stringify({ ok: true, result: { ok: true } }) + '\n');
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      fs.chmodSync(sockPath, 0o600);
      resolve();
    });
  });

  const bpEnv = {
    ...process.env,
    BATONPASS_BP_SOCK: sockPath,
    BATONPASS_AGENT_ID: 'dsh-voice-1',
    BATONPASS_HARNESS: 'dsh',
    BATONPASS_MODEL: 'deepseek-4-flash',
  };

  const runBpAsync = (args) => new Promise((resolve, reject) => {
    const child = spawn(bpBin, args, { env: bpEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code) => resolve({ status: code, stdout, stderr }));
  });

  let mcpChild = null;
  try {
    // 4a. Codex Appendix F reproduction: ping #1, slow bp_ask_human #2 (650ms), ping #3 (+ fast bp_ask_status #4)
    mcpChild = spawn(bpBin, ['mcp'], { env: bpEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const arrivalOrder = [];
    const arrivalTimes = new Map();
    const responsesById = new Map();
    let mcpOutBuf = '';
    let mcpStderr = '';

    const waitForId = (targetId) => new Promise((resolve, reject) => {
      const check = () => {
        if (responsesById.has(targetId)) {
          resolve(responsesById.get(targetId));
          return true;
        }
        return false;
      };
      if (check()) return;
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP id=${targetId}`)), 5000);
      mcpChild.stdout.on('data', () => {
        if (check()) clearTimeout(timer);
      });
    });

    mcpChild.stdout.on('data', (chunk) => {
      mcpOutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = mcpOutBuf.indexOf('\n')) !== -1) {
        const line = mcpOutBuf.slice(0, nl).trim();
        mcpOutBuf = mcpOutBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        arrivalOrder.push(msg.id);
        arrivalTimes.set(msg.id, Date.now());
        responsesById.set(msg.id, msg);
      }
    });
    mcpChild.stderr.on('data', (d) => { mcpStderr += d.toString('utf8'); });

    // Send ping #1 and confirm readiness
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    await waitForId(1);

    // Send slow bp_ask_human #2 (650ms), then immediately send ping #3 & fast bp_ask_status #4
    mcpChild.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'bp_ask_human', arguments: { question: 'Slow 650ms human ask?' } },
    }) + '\n');
    await new Promise((r) => setTimeout(r, 25));

    const tPing3Sent = Date.now();
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n');
    mcpChild.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'bp_ask_status', arguments: { askId: 'ask-async-1' } },
    }) + '\n');

    await waitForId(3);
    const ping3LatencyMs = arrivalTimes.get(3) - tPing3Sent;
    assert.ok(ping3LatencyMs < 150, `Codex Appendix F FAIL: ping #3 took ${ping3LatencyMs}ms (expected <150ms while bp_ask_human blocks!)`);
    assert.equal(responsesById.has(2), false, 'ping #3 MUST return strictly BEFORE slow bp_ask_human #2 finishes');

    await waitForId(4);
    const status4LatencyMs = arrivalTimes.get(4) - tPing3Sent;
    assert.ok(status4LatencyMs < 250, `Concurrent tools/call bp_ask_status #4 took ${status4LatencyMs}ms (expected <250ms)`);
    assert.equal(responsesById.has(2), false, 'Concurrent bp_ask_status #4 MUST return strictly BEFORE slow bp_ask_human #2');

    await waitForId(2);
    assert.equal(responsesById.get(2).result.isError, false);
    assert.ok(arrivalOrder.indexOf(3) < arrivalOrder.indexOf(2), `Expected #3 before #2, got order ${JSON.stringify(arrivalOrder)}`);
    assert.ok(arrivalOrder.indexOf(4) < arrivalOrder.indexOf(2), `Expected #4 before #2, got order ${JSON.stringify(arrivalOrder)}`);

    // Close stdin and verify clean drain exit 0
    mcpChild.stdin.end();
    const mcpExit = await new Promise((resolve, reject) => {
      mcpChild.once('error', reject);
      mcpChild.once('close', resolve);
    });
    assert.equal(mcpExit, 0, `bp mcp exited non-zero (${mcpExit}): ${mcpStderr}`);

    // 4b. Async Ask CLI round-trip: bp ask --async / bp ask-status / bp ask-wait / bp ask-cancel
    const submitRes = await runBpAsync(['ask', '--async', 'Ship Stage 6B?', '--options', 'Yes,No', '--timeout', '60']);
    assert.equal(submitRes.status, 0, submitRes.stderr);
    const submitJson = JSON.parse(submitRes.stdout.trim());
    assert.equal(submitJson.askId, 'ask-async-1');
    assert.equal(submitJson.status, 'pending');
    assert.equal(recorded.at(-1).method, 'bp.ask_submit');
    assert.equal(recorded.at(-1).params.options.length, 2);

    const statusRes = await runBpAsync(['ask-status', 'ask-async-1']);
    assert.equal(statusRes.status, 0, statusRes.stderr);
    assert.equal(recorded.at(-1).method, 'bp.ask_status');
    assert.equal(recorded.at(-1).params.askId, 'ask-async-1');

    statusPollCount = 0;
    const waitRes = await runBpAsync(['ask-wait', 'ask-wait-target', '--interval-ms', '100', '--timeout', '5']);
    assert.equal(waitRes.status, 0, waitRes.stderr);
    const waitJson = JSON.parse(waitRes.stdout.trim());
    assert.equal(waitJson.status, 'answered');
    assert.ok(statusPollCount >= 2, 'bp ask-wait must poll until non-pending terminal status');

    const cancelRes = await runBpAsync(['ask-cancel', 'ask-async-1', '--reason', 'Superseded by voice']);
    assert.equal(cancelRes.status, 0, cancelRes.stderr);
    const cancelJson = JSON.parse(cancelRes.stdout.trim());
    assert.equal(cancelJson.cancelled, true);
    assert.equal(recorded.at(-1).method, 'bp.ask_cancel');
    assert.deepEqual(recorded.at(-1).params, { askId: 'ask-async-1', reason: 'Superseded by voice' });
  } finally {
    if (mcpChild && mcpChild.exitCode === null) {
      mcpChild.kill('SIGKILL');
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. Host cursor restoration guard on VZVirtualMachineView exit / resignKey / handback
  const glassPanelSrc = fs.readFileSync(
    path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'GlassPanel.swift'),
    'utf8',
  );
  assert.match(glassPanelSrc, /private func restoreHostCursorOnMain\(/);
  assert.match(glassPanelSrc, /NSCursor\.setHiddenUntilMouseMoves\(false\)/);
  assert.match(glassPanelSrc, /NSCursor\.unhide\(\)/);
  assert.match(glassPanelSrc, /NSCursor\.arrow\.set\(\)/);
  assert.match(glassPanelSrc, /func windowDidResignKey\(_ notification: Notification\)/);
  const exitFnIdx = glassPanelSrc.indexOf('private func handleViewportMouseExited()');
  const exitRestoreIdx = glassPanelSrc.indexOf('restoreHostCursorOnMain(forceArrow: true)', exitFnIdx);
  const exitHoverGuardIdx = glassPanelSrc.indexOf('guard isHoverBrakeActive else { return }', exitFnIdx);
  assert.ok(
    exitFnIdx > 0 && exitRestoreIdx > exitFnIdx && exitHoverGuardIdx > exitRestoreIdx,
    'handleViewportMouseExited MUST restore host cursor BEFORE checking isHoverBrakeActive',
  );
});

test('Stage 7: 26-method VsockBridge whitelist, 6 bp CLI explore/merge commands, 25-tool bp mcp, and AGENT_GUIDE.md (#367)', { skip: !isDarwinArm64 }, async () => {
  const stage7TreeMethods = [
    'bp.tree.fork_explore',
    'bp.tree.list_slots',
    'bp.tree.compare',
    'bp.tree.propose_merge',
    'bp.tree.merge_status',
    'bp.tree.release_slot',
  ];
  const all26Methods = [
    'bp.ping',
    'bp.status',
    'bp.context',
    'bp.observe',
    'bp.act',
    'bp.exec',
    'bp.ack',
    'bp.ask',
    'bp.ask_submit',
    'bp.ask_status',
    'bp.ask_cancel',
    'bp.need_human',
    'bp.tree',
    ...stage7TreeMethods,
    'bp.milestone',
    'bp.relay.create',
    'bp.relay.list',
    'bp.relay.inspect',
    'bp.relay.claim',
    'bp.relay.complete',
    'bp.relay.cancel',
  ];
  const stage7McpTools = [
    'bp_tree_fork_explore',
    'bp_tree_list_slots',
    'bp_tree_compare',
    'bp_tree_propose_merge',
    'bp_tree_merge_status',
    'bp_tree_release_slot',
  ];
  const all25McpTools = [
    'bp_status',
    'bp_context',
    'bp_observe',
    'bp_act',
    'bp_exec',
    'bp_ack',
    'bp_ask_human',
    'bp_ask_submit',
    'bp_ask_status',
    'bp_ask_cancel',
    'bp_need_human',
    'bp_tree',
    ...stage7McpTools,
    'bp_milestone',
    'bp_relay_create',
    'bp_relay_list',
    'bp_relay_inspect',
    'bp_relay_claim',
    'bp_relay_complete',
    'bp_relay_cancel',
  ];

  // 1. Source invariants in VsockBridge.swift, batonpass-bp/main.swift, and AGENT_GUIDE.md
  const vsockSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-vmhost', 'VsockBridge.swift'), 'utf8');
  const bpMainSrc = fs.readFileSync(path.join(pkgRoot, 'Sources', 'batonpass-bp', 'main.swift'), 'utf8');
  for (const method of stage7TreeMethods) {
    assert.ok(vsockSrc.includes(`"${method}"`), `VsockBridge.swift MUST whitelist ${method}`);
    assert.ok(bpMainSrc.includes(`"${method}"`), `batonpass-bp/main.swift MUST route ${method}`);
  }
  for (const toolName of stage7McpTools) {
    assert.ok(bpMainSrc.includes(`"${toolName}"`), `batonpass-bp/main.swift MUST expose MCP tool ${toolName}`);
  }
  const guideMd = buildAgentGuideMarkdown();
  assert.match(guideMd, /bp explore/);
  assert.match(guideMd, /bp slots/);
  assert.match(guideMd, /bp compare/);
  assert.match(guideMd, /bp merge-propose/);
  assert.match(guideMd, /bp merge-status/);
  assert.match(guideMd, /bp slot-release/);
  assert.match(guideMd, /Exposes 25 guest-safe tools:/);
  for (const toolName of stage7McpTools) {
    assert.ok(guideMd.includes(toolName), `AGENT_GUIDE.md MUST document ${toolName}`);
  }

  // 2. Resolve compiled Stage 7 binaries (if live bin/ is intentionally frozen, build strictly in ephemeral /tmp)
  let stage7VmhostBin = vmhostBin;
  let stage7BpBin = bpBin;
  let ephemeralBuildDir = null;

  const probe = spawnSync(
    vmhostBin,
    ['check-guest-call', JSON.stringify({ type: 'guest_call', guestReqId: 'probe-s7', method: 'bp.tree.fork_explore', params: {} })],
    { encoding: 'utf8' },
  );
  if (probe.status !== 0) {
    ephemeralBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-stage7-test-bin-'));
    buildMacosVmBinaries({ outDir: ephemeralBuildDir, sign: true, signIdentity: '-', force: true });
    stage7VmhostBin = path.join(ephemeralBuildDir, 'batonpass-vmhost');
    stage7BpBin = path.join(ephemeralBuildDir, 'guest-tools', 'bp');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-stage7-uds-'));
  const sockPath = path.join(tmpDir, 'bp.sock');
  const captured = [];

  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const req = JSON.parse(line);
      captured.push(req);

      let result = { ok: true, method: req.method, params: req.params };
      if (req.method === 'bp.tree.fork_explore') {
        result = {
          slotId: 'slot-01',
          slotLeaseId: 'lease-01',
          mountName: 'bp-slot-a1b2',
          guestPath: '/Volumes/My Shared Files/bp-slot-a1b2',
          branchId: 'br_explore_1',
          branchLabel: req.params.branchLabel || 'Route B',
          premise: req.params.premise,
          status: 'active',
          changedFileCount: 0,
          isolationNotice: '隔离分支槽防止多 Harness 并发覆盖与基线串线；同虚拟机内进程不构成防恶意偷看的强盲测隔离。',
        };
      } else if (req.method === 'bp.tree.list_slots') {
        result = {
          policy: { enabled: true, maxConcurrentSlots: 4 },
          slots: [
            {
              slotId: 'slot-01',
              branchId: 'br_explore_1',
              branchLabel: 'Route B',
              guestPath: '/Volumes/My Shared Files/bp-slot-a1b2',
              premise: 'Use rear visitor entrance',
              assignedHarness: { agentId: 'dsh-7', harness: 'dsh' },
              status: 'active',
              changedFileCount: 2,
            },
          ],
          isolationNotice: '隔离分支槽防止多 Harness 并发覆盖与基线串线。',
        };
      } else if (req.method === 'bp.tree.compare') {
        result = {
          baseNodeId: req.params.baseNodeId || 'node_lca',
          nodeIds: req.params.nodeIds,
          changedFiles: ['路线.xlsx'],
        };
      } else if (req.method === 'bp.tree.propose_merge') {
        result = {
          mergeId: req.params.mergeId || 'merge-01',
          status: req.params.submitOutput ? 'agent_submitted_ready' : 'planned',
          requiresHumanConfirmation: true,
        };
      } else if (req.method === 'bp.tree.merge_status') {
        result = {
          mergeId: req.params.mergeId || 'merge-01',
          status: 'awaiting_agent_output',
          agentMergeSlot: {
            slotId: 'mslot-1',
            writableOutputGuestPath: '/Volumes/My Shared Files/bp-merge-m1/output',
          },
        };
      } else if (req.method === 'bp.tree.release_slot') {
        result = {
          slotId: req.params.slotId,
          status: 'released',
          sealedNodeId: req.params.sealCheckpoint ? 'node_sealed_9' : undefined,
        };
      }
      socket.end(JSON.stringify({ ok: true, result }) + '\n');
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      fs.chmodSync(sockPath, 0o600);
      resolve();
    });
  });

  const bpEnv = {
    ...process.env,
    BATONPASS_BP_SOCK: sockPath,
    BATONPASS_AGENT_ID: 'dsh-7',
    BATONPASS_HARNESS: 'dsh',
    BATONPASS_MODEL: 'deepseek-4-flash',
    BATONPASS_AGENT_LABEL: 'Stage7 Explorer',
  };

  const runBpAsync = (args) => new Promise((resolve, reject) => {
    const child = spawn(stage7BpBin, args, { env: bpEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code) => resolve({ status: code, stdout, stderr }));
  });

  let mcpChild = null;
  try {
    // 3. Compiled `batonpass-vmhost check-guest-call`: exact 26-method whitelist + negative rejections
    for (const method of all26Methods) {
      const frame = {
        type: 'guest_call',
        guestReqId: `s7-${method}`,
        method,
        params: {},
        agent: { agentId: 'dsh-7', harness: 'dsh' },
      };
      const res = spawnSync(stage7VmhostBin, ['check-guest-call', JSON.stringify(frame)], { encoding: 'utf8' });
      assert.equal(res.status, 0, `Stage 7 check-guest-call rejected allowed method ${method}: ${res.stdout} ${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.method, method);
      assert.equal(parsed.allowedMethodsCount, 26);
      assert.equal(parsed.maxPayloadBytes, (method === 'bp.ask' || method === 'bp.ask_submit') ? 2 * 1024 * 1024 : 256 * 1024);
    }

    for (const disallowed of ['bp.tree.commit_merge', 'bp.tree.delete_branch', 'bp.tree.force_overwrite', 'vm.set_folders']) {
      const frame = { type: 'guest_call', guestReqId: 's7-bad', method: disallowed, params: {} };
      const res = spawnSync(stage7VmhostBin, ['check-guest-call', JSON.stringify(frame)], { encoding: 'utf8' });
      assert.notEqual(res.status, 0, `Stage 7 check-guest-call MUST reject disallowed method ${disallowed}`);
      assert.equal(JSON.parse(res.stdout.trim()).code, 'METHOD_NOT_ALLOWED');
    }

    // 4. `bp guide` includes Stage 7 CLI & 25 MCP tools
    const guideRes = await runBpAsync(['guide']);
    assert.equal(guideRes.status, 0, guideRes.stderr);
    assert.match(guideRes.stdout, /bp explore/);
    assert.match(guideRes.stdout, /bp merge-propose/);
    assert.match(guideRes.stdout, /25 guest-safe tools/);
    assert.match(guideRes.stdout, /bp_tree_fork_explore/);

    // 5. Real CLI round-trip for all 6 new Stage 7 commands
    const exploreRes = await runBpAsync([
      'explore', '改用楼后访客入口排路',
      '--from-node', 'node_1',
      '--grant', 'grant_1',
      '--mount', 'Workspace',
      '--label', 'Route B',
      '--task', 'task_42',
      '--ttl', '3600',
    ]);
    assert.equal(exploreRes.status, 0, exploreRes.stderr);
    assert.equal(JSON.parse(exploreRes.stdout.trim()).slotId, 'slot-01');
    assert.equal(captured.at(-1).method, 'bp.tree.fork_explore');
    assert.deepEqual(captured.at(-1).params, {
      premise: '改用楼后访客入口排路',
      baseNodeId: 'node_1',
      fromNodeId: 'node_1',
      sourceGrantId: 'grant_1',
      sourceMountName: 'Workspace',
      label: 'Route B',
      taskId: 'task_42',
      ttlMs: 3_600_000,
    });

    const slotsRes = await runBpAsync(['slots', '--status', 'active', '--branch', 'br_explore_1', '--all']);
    assert.equal(slotsRes.status, 0, slotsRes.stderr);
    assert.equal(captured.at(-1).method, 'bp.tree.list_slots');
    assert.deepEqual(captured.at(-1).params, {
      status: 'active',
      branchId: 'br_explore_1',
      includeReleased: true,
    });

    const slotsAllOnly = await runBpAsync(['slots', '--all']);
    assert.equal(slotsAllOnly.status, 0, slotsAllOnly.stderr);
    assert.deepEqual(captured.at(-1).params, { status: 'all', includeReleased: true });

    const slotsText = await runBpAsync(['slots', '--text']);
    assert.equal(slotsText.status, 0, slotsText.stderr);
    assert.match(slotsText.stdout, /Exploration Policy: enabled=true maxConcurrentSlots=4/);
    assert.match(slotsText.stdout, /slot-01 branch=Route B harness=dsh changed=2/);

    const cmpRes = await runBpAsync(['compare', 'node_a', 'node_b', 'node_c', '--base', 'node_0', '--structured']);
    assert.equal(cmpRes.status, 0, cmpRes.stderr);
    assert.equal(captured.at(-1).method, 'bp.tree.compare');
    assert.deepEqual(captured.at(-1).params, {
      nodeIds: ['node_a', 'node_b', 'node_c'],
      baseNodeId: 'node_0',
      includeStructuredDiffs: true,
    });

    const cmpCsvRes = await runBpAsync(['compare', '--nodes', 'node_x,node_y']);
    assert.equal(cmpCsvRes.status, 0, cmpCsvRes.stderr);
    assert.deepEqual(captured.at(-1).params, { nodeIds: ['node_x', 'node_y'] });

    const cmpSlotRes = await runBpAsync(['compare', '--slot', 'slot-01']);
    assert.equal(cmpSlotRes.status, 0, cmpSlotRes.stderr);
    assert.deepEqual(captured.at(-1).params, { slotId: 'slot-01' });

    const cmpTooFew = await runBpAsync(['compare', 'only_one']);
    assert.notEqual(cmpTooFew.status, 0, 'bp compare MUST reject fewer than 2 nodes');

    const proposeRes = await runBpAsync([
      'merge-propose',
      '--nodes', 'node_a,node_b',
      '--instruction', '保留 A 的到达时间，取 B 的步行段',
      '--target-branch', 'main',
      '--base', 'node_0',
      '--task', 'task_42',
    ]);
    assert.equal(proposeRes.status, 0, proposeRes.stderr);
    assert.equal(JSON.parse(proposeRes.stdout.trim()).mergeId, 'merge-01');
    assert.equal(captured.at(-1).method, 'bp.tree.propose_merge');
    assert.deepEqual(captured.at(-1).params, {
      nodeIds: ['node_a', 'node_b'],
      instruction: '保留 A 的到达时间，取 B 的步行段',
      targetBranchId: 'main',
      baseNodeId: 'node_0',
      taskId: 'task_42',
    });

    const submitLayer3Res = await runBpAsync([
      'merge-propose',
      '--merge-id', 'merge-01',
      '--submit',
      '--summary', 'Combined slide deck in output/',
    ]);
    assert.equal(submitLayer3Res.status, 0, submitLayer3Res.stderr);
    assert.equal(JSON.parse(submitLayer3Res.stdout.trim()).status, 'agent_submitted_ready');
    assert.equal(captured.at(-1).method, 'bp.tree.propose_merge');
    assert.deepEqual(captured.at(-1).params, {
      mergeId: 'merge-01',
      submitOutput: true,
      summary: 'Combined slide deck in output/',
    });

    const statusOneRes = await runBpAsync(['merge-status', 'merge-01']);
    assert.equal(statusOneRes.status, 0, statusOneRes.stderr);
    assert.equal(captured.at(-1).method, 'bp.tree.merge_status');
    assert.deepEqual(captured.at(-1).params, { mergeId: 'merge-01' });

    const statusAllRes = await runBpAsync(['merge-status']);
    assert.equal(statusAllRes.status, 0, statusAllRes.stderr);
    assert.deepEqual(captured.at(-1).params, {});

    const releaseRes = await runBpAsync([
      'slot-release', 'slot-01',
      '--reason', 'Merged into main',
      '--seal',
      '--label', 'Final exploration checkpoint',
    ]);
    assert.equal(releaseRes.status, 0, releaseRes.stderr);
    assert.equal(JSON.parse(releaseRes.stdout.trim()).status, 'released');
    assert.equal(captured.at(-1).method, 'bp.tree.release_slot');
    assert.deepEqual(captured.at(-1).params, {
      slotId: 'slot-01',
      reason: 'Merged into main',
      sealCheckpoint: true,
      sealLabel: 'Final exploration checkpoint',
    });

    const releaseMissing = await runBpAsync(['slot-release']);
    assert.notEqual(releaseMissing.status, 0, 'bp slot-release MUST require <slotId>');

    // 6. Real compiled `bp mcp` stdio JSON-RPC 2.0: exact 25 tools + round-trip calls for all 6 new tools
    mcpChild = spawn(stage7BpBin, ['mcp'], { env: bpEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const mcpResponses = [];
    let mcpOutBuf = '';
    let mcpStderr = '';
    mcpChild.stdout.on('data', (chunk) => {
      mcpOutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = mcpOutBuf.indexOf('\n')) !== -1) {
        const line = mcpOutBuf.slice(0, nl).trim();
        mcpOutBuf = mcpOutBuf.slice(nl + 1);
        if (line) mcpResponses.push(JSON.parse(line));
      }
    });
    mcpChild.stderr.on('data', (d) => { mcpStderr += d.toString('utf8'); });

    const mcpRequests = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bp_tree_fork_explore', arguments: { premise: 'Try alt layout', label: 'Alt' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bp_tree_list_slots', arguments: { status: 'active' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bp_tree_compare', arguments: { nodeIds: ['n1', 'n2'], includeStructuredDiffs: true } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'bp_tree_propose_merge', arguments: { nodeIds: ['n1', 'n2'], instruction: 'Take B walking segment' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'bp_tree_merge_status', arguments: { mergeId: 'merge-01' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'bp_tree_release_slot', arguments: { slotId: 'slot-01', sealCheckpoint: true } } },
    ];
    for (const msg of mcpRequests) {
      mcpChild.stdin.write(JSON.stringify(msg) + '\n');
    }
    mcpChild.stdin.end();

    const mcpExit = await new Promise((resolve, reject) => {
      mcpChild.once('error', reject);
      mcpChild.once('close', resolve);
    });
    assert.equal(mcpExit, 0, `Stage 7 bp mcp exited non-zero (${mcpExit}): ${mcpStderr}`);
    assert.equal(mcpResponses.length, 7);

    const byId = new Map(mcpResponses.map((r) => [r.id, r]));
    const toolNames = byId.get(1).result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, all25McpTools);
    assert.equal(toolNames.length, 25);

    assert.equal(byId.get(2).result.isError, false);
    assert.equal(JSON.parse(byId.get(2).result.content[0].text).slotId, 'slot-01');
    assert.equal(byId.get(3).result.isError, false);
    assert.equal(JSON.parse(byId.get(3).result.content[0].text).slots.length, 1);
    assert.equal(byId.get(4).result.isError, false);
    assert.deepEqual(JSON.parse(byId.get(4).result.content[0].text).nodeIds, ['n1', 'n2']);
    assert.equal(byId.get(5).result.isError, false);
    assert.equal(JSON.parse(byId.get(5).result.content[0].text).mergeId, 'merge-01');
    assert.equal(byId.get(6).result.isError, false);
    assert.equal(JSON.parse(byId.get(6).result.content[0].text).status, 'awaiting_agent_output');
    assert.equal(byId.get(7).result.isError, false);
    assert.equal(JSON.parse(byId.get(7).result.content[0].text).status, 'released');
  } finally {
    if (mcpChild && mcpChild.exitCode === null) {
      mcpChild.kill('SIGKILL');
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (ephemeralBuildDir) {
      fs.rmSync(ephemeralBuildDir, { recursive: true, force: true });
    }
  }
});
