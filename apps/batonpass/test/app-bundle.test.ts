import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildMcpClientConfigJson,
  buildRelaunchArgs,
  ensureSecureAppUserDataDir,
  extractElectronCliArgs,
  readAppConfig,
  writeAppConfig,
} from '../src/main/app-config.js';
import { deriveTrayDisplay } from '../src/main/tray-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

function makeTempPrivateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-appcfg-test-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

test('app-config persists 0600 JSON atomically and enforces symlink/permission security checks (#93 #1)', () => {
  const base = makeTempPrivateDir();
  try {
    const stateDir = path.join(base, '.batonpass');
    const cfgPath = path.join(stateDir, 'config.json');

    // 1. Missing dir/file returns safe open-web defaults
    assert.deepEqual(readAppConfig(cfgPath), {
      policyMode: 'open-web',
      sites: ['github', 'notion', 'figma'],
    });

    // 2. Atomic write creates 0700 dir & 0600 file and sanitizes invalid sites
    const written = writeAppConfig(
      {
        policyMode: 'strict',
        sites: ['github', 'figma', 'evil-site' as never, 'github'],
      },
      cfgPath,
    );
    assert.deepEqual(written, { policyMode: 'strict', sites: ['github', 'figma'] });
    assert.equal(fs.lstatSync(stateDir).mode & 0o777, 0o700);
    assert.equal(fs.lstatSync(cfgPath).mode & 0o777, 0o600);
    assert.deepEqual(readAppConfig(cfgPath), { policyMode: 'strict', sites: ['github', 'figma'] });

    // 3. Reject overly broad 0644 config file
    fs.chmodSync(cfgPath, 0o644);
    assert.throws(() => readAppConfig(cfgPath), /Insecure permissions/i);
    fs.chmodSync(cfgPath, 0o600);

    // 4. Reject symlink config file on both read and write
    const realTarget = path.join(base, 'target.json');
    fs.writeFileSync(realTarget, '{"policyMode":"open-web"}\n', { mode: 0o600 });
    fs.unlinkSync(cfgPath);
    fs.symlinkSync(realTarget, cfgPath);
    assert.throws(() => readAppConfig(cfgPath), /symlink/i);
    assert.throws(() => writeAppConfig({ policyMode: 'open-web', sites: ['github'] }, cfgPath), /symlink/i);
    fs.unlinkSync(cfgPath);

    // 5. Reject overly broad 0755 parent directory
    fs.chmodSync(stateDir, 0o755);
    assert.throws(() => readAppConfig(cfgPath), /Insecure permissions/i);
    fs.chmodSync(stateDir, 0o700);

    // 6. ensureSecureAppUserDataDir creates 0700 ~/.batonpass/app-userdata
    const userDataDir = ensureSecureAppUserDataDir(stateDir);
    assert.equal(userDataDir, path.join(stateDir, 'app-userdata'));
    assert.equal(fs.lstatSync(userDataDir).mode & 0o777, 0o700);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('extractElectronCliArgs, buildRelaunchArgs, and buildMcpClientConfigJson handle packaged .app vs dev CLI cleanly (#96 #1)', () => {
  // Packaged .app (!process.defaultApp): user flags begin at argv[1] — --strict must NEVER be dropped!
  assert.deepEqual(
    extractElectronCliArgs(
      ['/Applications/BatonPass.app/Contents/MacOS/BatonPass', '--strict', '--no-initial-window', '--app'],
      false,
    ),
    ['--strict', '--no-initial-window', '--app'],
  );
  assert.deepEqual(
    extractElectronCliArgs(
      ['/Applications/BatonPass.app/Contents/MacOS/BatonPass', '--sites=github', '--app', '--policy-mode=strict'],
      false,
    ),
    ['--sites=github', '--app', '--policy-mode=strict'],
  );

  // Dev Electron CLI (process.defaultApp === true): argv[1] is the entry script, flags start at argv[2]
  assert.deepEqual(
    extractElectronCliArgs(
      ['/path/to/Electron', './dist/main/index.js', '--app', '--strict'],
      true,
    ),
    ['--app', '--strict'],
  );

  // App bundle relaunch strips -psn_*, duplicates, and stray positional args
  assert.deepEqual(
    buildRelaunchArgs(
      ['/Applications/BatonPass.app/Contents/MacOS/BatonPass', '-psn_0_12345', '--app', '--strict', '--policy-mode=open-web'],
      'strict',
      { isAppBundle: true },
    ),
    ['--app', '--policy-mode=strict'],
  );

  // Dev CLI relaunch preserves entry script and unrelated flags while normalizing policy-mode
  assert.deepEqual(
    buildRelaunchArgs(
      ['electron', './dist/main/index.js', '--app', '--policy-mode', 'strict', '--sites=github'],
      'open-web',
      { isAppBundle: false },
    ),
    ['./dist/main/index.js', '--sites=github', '--app', '--policy-mode=open-web'],
  );

  // Zero-secret MCP client JSON
  const jsonText = buildMcpClientConfigJson({
    bridgeEntryPath: '/repo/packages/core/dist/mcp-stdio-bridge.js',
    nodeBinary: '/opt/homebrew/bin/node',
  });
  const parsed = JSON.parse(jsonText) as {
    mcpServers: { batonpass: { command: string; args: string[]; env?: unknown } };
  };
  assert.equal(parsed.mcpServers.batonpass.command, '/opt/homebrew/bin/node');
  assert.deepEqual(parsed.mcpServers.batonpass.args, ['/repo/packages/core/dist/mcp-stdio-bridge.js']);
  assert.equal(parsed.mcpServers.batonpass.env, undefined, 'Auto-discovery MCP JSON must contain zero secret tokens');
  assert.ok(!/token/i.test(jsonText));

  // Static audit invariants on index.ts & mcp-call.ts (#96 #1 & #2)
  const indexSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'index.ts'), 'utf8');
  assert.match(indexSrc, /extractElectronCliArgs\(process\.argv\)/);
  assert.ok(!/const argv = process\.argv\.slice\(2\)/.test(indexSrc), 'index.ts must not drop argv[1] in packaged .app');

  const mcpCallSrc = fs.readFileSync(path.join(appRoot, 'src', 'demo', 'mcp-call.ts'), 'utf8');
  assert.ok(!/state\.bridgeEntry/.test(mcpCallSrc), 'mcp-call.ts must never execute untrusted bridgeEntry from state JSON');
  assert.match(mcpCallSrc, /MAX_LIVE_STATE_BYTES/);
  assert.match(mcpCallSrc, /sockSt\.isSocket\(\)/);
});

test('deriveTrayDisplay renders compact HOLD badges, clears title when idle, and formats 3-state display mode labels (#93 #2 / #100 #4)', () => {
  const fullIdle = deriveTrayDisplay({
    policyMode: 'open-web',
    seatCount: 2,
    pendingHoldCount: 0,
    displayMode: 'full',
    mcpReady: true,
  });
  assert.equal(fullIdle.title, '');
  assert.equal(fullIdle.fullModeChecked, true);
  assert.equal(fullIdle.miniModeChecked, false);
  assert.equal(fullIdle.hiddenModeChecked, false);
  assert.equal(fullIdle.miniModeEnabled, true);
  assert.match(fullIdle.statusLine, /Open-Web 模式 · 2 个座席/);
  assert.match(fullIdle.mcpLine, /MCP 自动发现已就绪/);

  const miniIdle = deriveTrayDisplay({
    policyMode: 'open-web',
    seatCount: 2,
    pendingHoldCount: 0,
    displayMode: 'mini',
    mcpReady: true,
  });
  assert.equal(miniIdle.miniModeChecked, true);
  assert.match(miniIdle.statusLine, /迷你浮窗/);

  const hiddenBg = deriveTrayDisplay({
    policyMode: 'open-web',
    seatCount: 1,
    pendingHoldCount: 0,
    displayMode: 'hidden',
    mcpReady: true,
  });
  assert.equal(hiddenBg.hiddenModeChecked, true);
  assert.match(hiddenBg.statusLine, /后台运行/);

  const oneHold = deriveTrayDisplay({
    policyMode: 'open-web',
    seatCount: 1,
    pendingHoldCount: 1,
    displayMode: 'full',
    mcpReady: true,
  });
  assert.equal(oneHold.title, ' ⛨');
  assert.equal(oneHold.miniModeEnabled, false, 'Mini mode must be disabled while Commit Card HOLD is pending');
  assert.match(oneHold.statusLine, /1 项待审批/);

  const multiHold = deriveTrayDisplay({
    policyMode: 'strict',
    seatCount: 3,
    pendingHoldCount: 3,
    displayMode: 'full',
    mcpReady: false,
    vmState: 'running',
    vmWindowMode: 'mini',
  });
  assert.equal(multiHold.title, ' ⛨3');
  assert.match(multiHold.statusLine, /Strict Airlock 模式 · 3 个座席 · 3 项待审批/);
  assert.equal(multiHold.vmActive, true);
  assert.equal(multiHold.vmPaused, false);
  assert.match(multiHold.vmMenuLabel, /隔离 macOS 与文件夹授权.*运行中/);

  const vmPaused = deriveTrayDisplay({
    policyMode: 'open-web',
    seatCount: 1,
    pendingHoldCount: 0,
    displayMode: 'full',
    mcpReady: true,
    vmState: 'paused',
    vmFolderChangedCount: 4,
  });
  assert.equal(vmPaused.vmActive, true);
  assert.equal(vmPaused.vmPaused, true);
  assert.match(vmPaused.vmMenuLabel, /已冻结/);
  assert.equal(vmPaused.vmChangesLabel, '⚡ 共享文件夹有 4 处待查看改动');
  assert.equal(fullIdle.vmChangesLabel, null);
});

test('Generated icons exist and macOS bundle plist/launcher/uninstaller helpers pass validation (#93 #3)', async () => {
  // 1. Verify generated PNG template icons (18x18 & 36x36) and ICNS container magic
  const tray1x = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'tray-iconTemplate.png'));
  const tray2x = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'tray-iconTemplate@2x.png'));
  const icns = fs.readFileSync(path.join(appRoot, 'assets', 'BatonPass.icns'));
  assert.deepEqual([...tray1x.subarray(0, 4)], [137, 80, 78, 71], 'tray 1x must be valid PNG');
  assert.equal(tray1x.readUInt32BE(16), 18);
  assert.equal(tray1x.readUInt32BE(20), 18);
  assert.equal(tray2x.readUInt32BE(16), 36);
  assert.equal(tray2x.readUInt32BE(20), 36);
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns', 'BatonPass.icns must have Apple icns header');
  assert.equal(icns.readUInt32BE(4), icns.length);

  // 2. Verify Info.plist patching & hot-linked launcher generation
  const installer = (await import('../scripts/install-macos-app.mjs')) as {
    BATONPASS_PLIST_ENTRIES: Record<string, string | boolean>;
    patchInfoPlistXml: (xml: string, entries: Record<string, string | boolean>) => string;
    buildLauncherMjs: (workspaceRoot: string) => string;
    buildLauncherPackageJson: () => string;
  };
  const uninstaller = (await import('../scripts/uninstall-macos-app.mjs')) as {
    uninstallMacosApp: (opts: { targetApp: string }) => { removed: boolean };
  };

  const samplePlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
\t<key>CFBundleName</key>
\t<string>Electron</string>
\t<key>CFBundleExecutable</key>
\t<string>Electron</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.github.Electron</string>
\t<key>NSPrincipalClass</key>
\t<string>AtomApplication</string>
</dict>
</plist>
`;
  const patched = installer.patchInfoPlistXml(samplePlist, installer.BATONPASS_PLIST_ENTRIES);
  assert.match(patched, /<key>CFBundleName<\/key>\s*<string>BatonPass<\/string>/);
  assert.match(patched, /<key>CFBundleExecutable<\/key>\s*<string>BatonPass<\/string>/);
  assert.match(patched, /<key>CFBundleIdentifier<\/key>\s*<string>dev\.batonpass\.app<\/string>/);
  assert.match(patched, /<key>CFBundleIconFile<\/key>\s*<string>BatonPass\.icns<\/string>/);
  assert.match(patched, /<key>LSUIElement<\/key>\s*<false\/>/);
  assert.match(patched, /<key>NSHighResolutionCapable<\/key>\s*<true\/>/);
  assert.match(patched, /<key>LSMinimumSystemVersion<\/key>\s*<string>13\.0<\/string>/);
  assert.match(patched, /<key>NSPrincipalClass<\/key>\s*<string>AtomApplication<\/string>/, 'Existing keys must be preserved');

  // Verify `$` characters in replacement values are treated literally (no regex `$&` expansion, #96 Low)
  const dollarPatched = installer.patchInfoPlistXml(samplePlist, { CFBundleName: 'Pass$&$$1' });
  assert.ok(dollarPatched.includes('<string>Pass$&amp;$$1</string>'), 'Dollar replacement sequences must stay literal');

  const launcher = installer.buildLauncherMjs('/Users/example/AgentContainer');
  assert.match(launcher, /BATONPASS_APP_BUNDLE = '1'/);
  assert.match(launcher, /BATONPASS_WORKSPACE_ROOT = WORKSPACE_ROOT/);
  assert.match(launcher, /'--app'/);
  assert.match(launcher, /'apps', 'batonpass', 'dist', 'main', 'index\.js'/);

  const launcherPkg = JSON.parse(installer.buildLauncherPackageJson()) as { type: string; main: string };
  assert.equal(launcherPkg.type, 'module');
  assert.equal(launcherPkg.main, './launcher.mjs');

  // 3. Uninstaller refuses non-.app, symlinks, and unrelated .app bundles
  const tmpDir = makeTempPrivateDir();
  try {
    assert.throws(() => uninstaller.uninstallMacosApp({ targetApp: path.join(tmpDir, 'not-an-app') }), /non-\.app/i);

    const foreignApp = path.join(tmpDir, 'Other.app');
    fs.mkdirSync(path.join(foreignApp, 'Contents'), { recursive: true });
    fs.writeFileSync(
      path.join(foreignApp, 'Contents', 'Info.plist'),
      '<plist><dict><key>CFBundleIdentifier</key><string>com.other.app</string></dict></plist>',
    );
    assert.throws(() => uninstaller.uninstallMacosApp({ targetApp: foreignApp }), /does not match bundle id/i);

    const symApp = path.join(tmpDir, 'Link.app');
    fs.symlinkSync(foreignApp, symApp);
    assert.throws(() => uninstaller.uninstallMacosApp({ targetApp: symApp }), /symlink/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install-macos-app.mjs resolves persistent local codesign identity, enforces option-injection guards, and falls back gracefully to ad-hoc (#261)', async () => {
  const installer = (await import('../scripts/install-macos-app.mjs')) as {
    DEFAULT_CODESIGN_IDENTITY: string;
    validateSigningIdentity: (raw: string) => string;
    parseCodeSignIdentities: (stdout: string) => Array<{ sha1: string; name: string }>;
    resolveAppSigningIdentity: (opts?: {
      cliIdentity?: string;
      envIdentity?: string;
      availableIdentities?: Array<{ sha1: string; name: string }>;
      defaultIdentity?: string;
    }) => { mode: string; identity: string; displayName: string; sha1: string | null };
    buildAppCodesignArgs: (opts: {
      appPath: string;
      signing: { identity: string };
    }) => string[];
    parseCli: (argv: string[]) => { targetApp: string; sign: boolean; signIdentity?: string };
  };

  assert.equal(installer.DEFAULT_CODESIGN_IDENTITY, 'BatonPass Local Dev');

  // 1. parseCodeSignIdentities extracts valid identities and drops revoked/CSSMERR lines
  const sampleFindIdentity = [
    '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "BatonPass Local Dev"',
    '  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Apple Development: Dev User (TEAM123456)"',
    '  3) CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC "Expired Cert" (CSSMERR_TP_CERT_EXPIRED)',
    '  4) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "BatonPass Local Dev"',
    '     3 valid identities found',
  ].join('\n');
  const parsed = installer.parseCodeSignIdentities(sampleFindIdentity);
  assert.deepEqual(parsed, [
    { sha1: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', name: 'BatonPass Local Dev' },
    {
      sha1: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      name: 'Apple Development: Dev User (TEAM123456)',
    },
  ]);

  // 2. Auto-detect picks "BatonPass Local Dev" -> unambiguous SHA-1; falls back cleanly to ad-hoc when absent
  const autoPersistent = installer.resolveAppSigningIdentity({ availableIdentities: parsed });
  assert.deepEqual(autoPersistent, {
    mode: 'persistent',
    identity: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    displayName: 'BatonPass Local Dev',
    sha1: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  });

  const autoFallback = installer.resolveAppSigningIdentity({ availableIdentities: [] });
  assert.deepEqual(autoFallback, {
    mode: 'ad-hoc',
    identity: '-',
    displayName: 'ad-hoc (-)',
    sha1: null,
  });

  // 3. Precedence: CLI > BATONPASS_CODESIGN_IDENTITY env > auto-detect; "-" forces ad-hoc even when cert exists
  const envSelected = installer.resolveAppSigningIdentity({
    envIdentity: 'Apple Development: Dev User (TEAM123456)',
    availableIdentities: parsed,
  });
  assert.equal(envSelected.mode, 'persistent');
  assert.equal(envSelected.identity, 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');

  const cliOverridesEnv = installer.resolveAppSigningIdentity({
    cliIdentity: '-',
    envIdentity: 'Apple Development: Dev User (TEAM123456)',
    availableIdentities: parsed,
  });
  assert.equal(cliOverridesEnv.mode, 'ad-hoc');
  assert.equal(cliOverridesEnv.identity, '-');

  const shaSelected = installer.resolveAppSigningIdentity({
    cliIdentity: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    availableIdentities: parsed,
  });
  assert.equal(shaSelected.mode, 'persistent');
  assert.equal(shaSelected.displayName, 'BatonPass Local Dev');

  // Explicit missing identity MUST fail closed (never silently downgrade to ad-hoc)
  assert.throws(
    () =>
      installer.resolveAppSigningIdentity({
        cliIdentity: 'NonExistent Cert',
        availableIdentities: parsed,
      }),
    /was not found/i,
  );
  assert.throws(
    () =>
      installer.resolveAppSigningIdentity({
        envIdentity: 'NonExistent Cert',
        availableIdentities: parsed,
      }),
    /was not found/i,
  );

  // 4. validateSigningIdentity strictly rejects option smuggling, NUL, newlines, shell metachars & oversize
  for (const bad of [
    '',
    '   ',
    '--options=runtime',
    '-s',
    'Cert;rm -rf /',
    'Cert$(whoami)',
    'Cert`id`',
    'Cert\nEvil',
    'Cert\0Null',
    'A'.repeat(129),
  ]) {
    assert.throws(
      () => installer.validateSigningIdentity(bad),
      /identity/i,
      `Unsafe signing identity must be rejected: ${JSON.stringify(bad)}`,
    );
  }

  // 5. buildAppCodesignArgs uses "--" option terminator, "--timestamp=none" (offline-safe),
  // and preserves nested framework identifiers (no --identifier with --deep)
  const args = installer.buildAppCodesignArgs({
    appPath: '/tmp/BatonPass.app',
    signing: autoPersistent,
  });
  assert.deepEqual(args, [
    '--force',
    '--deep',
    '--timestamp=none',
    '--sign',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    '--',
    '/tmp/BatonPass.app',
  ]);
  assert.throws(
    () => installer.buildAppCodesignArgs({ appPath: '/tmp/bad\0.app', signing: autoPersistent }),
    /Invalid appPath/i,
  );

  // Malformed availableIdentities records (non-SHA1) are ignored fail-closed
  const malformedIgnored = installer.resolveAppSigningIdentity({
    availableIdentities: [{ sha1: '--evil', name: 'BatonPass Local Dev' }],
  });
  assert.equal(malformedIgnored.mode, 'ad-hoc');
  assert.equal(malformedIgnored.identity, '-');

  // 6. parseCli parses --sign-identity cleanly and rejects missing/flag-smuggled values
  const cli1 = installer.parseCli(['--sign-identity', 'BatonPass Local Dev']);
  assert.equal(cli1.signIdentity, 'BatonPass Local Dev');
  const cli2 = installer.parseCli(['--sign-identity=-']);
  assert.equal(cli2.signIdentity, '-');
  assert.throws(() => installer.parseCli(['--sign-identity']), /requires an identity/i);
  assert.throws(() => installer.parseCli(['--sign-identity', '--no-sign']), /requires an identity/i);
  assert.throws(() => installer.parseCli(['--sign-identity', '-s']), /starting with "-"/i);
});
