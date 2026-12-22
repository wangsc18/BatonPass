#!/usr/bin/env node
/**
 * Hot-linked macOS `.app` bundle installer for BatonPass (dual Dock icon + menu-bar Tray).
 *
 * Clones Electron.app skeleton into a sibling staging bundle, renames the binary to `BatonPass`,
 * patches `Contents/Info.plist`, installs `BatonPass.icns`, and writes a thin hot-linked
 * `Contents/Resources/app/launcher.mjs` that loads `<repoRoot>/apps/batonpass/dist/main/index.js`
 * so subsequent `npm run build` runs never invalidate the `.app` code signature.
 *
 * Usage:
 *   node apps/batonpass/scripts/install-macos-app.mjs [--target /Applications/BatonPass.app] [--sign-identity <name|->] [--no-sign]
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateAllIcons } from './generate-icons.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '..', '..');

export const BATONPASS_BUNDLE_ID = 'dev.batonpass.app';
export const DEFAULT_APP_TARGET = '/Applications/BatonPass.app';
export const DEFAULT_CODESIGN_IDENTITY = 'BatonPass Local Dev';

const SHA1_HEX_RE = /^[0-9A-Fa-f]{40}$/;
const SAFE_IDENTITY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .:_()/@+-]{0,127}$/;

/**
 * Validates a macOS `codesign --sign` identity string fail-closed against option smuggling,
 * control characters, NUL bytes, and shell metacharacters.
 * Accepts exact `'-'` (ad-hoc), a 40-hex SHA-1 fingerprint, or a safe X.509 Common Name.
 */
export function validateSigningIdentity(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Code-signing identity must be a non-empty string');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Code-signing identity must not be empty');
  }
  if (trimmed === '-') {
    return '-';
  }
  if (trimmed.includes('\0') || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Code-signing identity contains forbidden control characters');
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`Refusing code-signing identity starting with "-": "${trimmed}"`);
  }
  if (SHA1_HEX_RE.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (!SAFE_IDENTITY_NAME_RE.test(trimmed)) {
    throw new Error(`Code-signing identity contains unsupported characters or exceeds 128 chars: "${trimmed}"`);
  }
  return trimmed;
}

/**
 * Parses `security find-identity -v -p codesigning` output into valid `{ sha1, name }` records,
 * skipping any revoked/untrusted entries marked with `(CSSMERR_...)`.
 */
export function parseCodeSignIdentities(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const out = [];
  const seenSha = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"\r\n]+)"(.*)$/.exec(line);
    if (!m) continue;
    const sha1 = m[1].toUpperCase();
    const name = m[2].trim();
    const trailing = m[3] ?? '';
    if (!name || /CSSMERR_/i.test(trailing) || /REVOKED|EXPIRED/i.test(trailing)) {
      continue;
    }
    if (seenSha.has(sha1)) continue;
    seenSha.add(sha1);
    out.push({ sha1, name });
  }
  return out;
}

/**
 * Resolves the code-signing identity for `BatonPass.app`:
 * 1. Explicit `--sign-identity` CLI flag (`'-'` forces ad-hoc; missing/invalid cert fails closed).
 * 2. Explicit `BATONPASS_CODESIGN_IDENTITY` env var (same strict validation).
 * 3. Auto-detect local `"BatonPass Local Dev"` persistent cert in login Keychain (resolves to unambiguous SHA-1).
 * 4. Graceful fallback to ad-hoc `'-'` for contributors without a local cert.
 */
export function resolveAppSigningIdentity({
  cliIdentity,
  envIdentity,
  availableIdentities = [],
  defaultIdentity = DEFAULT_CODESIGN_IDENTITY,
} = {}) {
  const available = Array.isArray(availableIdentities)
    ? availableIdentities
        .filter(
          (item) =>
            item &&
            typeof item.sha1 === 'string' &&
            SHA1_HEX_RE.test(item.sha1.trim()) &&
            typeof item.name === 'string' &&
            item.name.trim().length > 0,
        )
        .map((item) => ({
          sha1: item.sha1.trim().toUpperCase(),
          name: item.name.trim(),
        }))
    : [];
  const explicitRaw =
    typeof cliIdentity === 'string' && cliIdentity.trim()
      ? cliIdentity
      : typeof envIdentity === 'string' && envIdentity.trim()
        ? envIdentity
        : null;

  if (explicitRaw !== null) {
    const validated = validateSigningIdentity(explicitRaw);
    if (validated === '-') {
      return { mode: 'ad-hoc', identity: '-', displayName: 'ad-hoc (-)', sha1: null };
    }
    const matched = available.find(
      (item) =>
        item &&
        (item.sha1.toUpperCase() === validated.toUpperCase() || item.name === validated),
    );
    if (!matched) {
      throw new Error(
        `Requested code-signing identity "${validated}" was not found in valid Keychain codesigning identities. ` +
          'Run `npm run setup:codesign` or pass `--sign-identity -` for ad-hoc signing.',
      );
    }
    return {
      mode: 'persistent',
      identity: matched.sha1.toUpperCase(),
      displayName: matched.name,
      sha1: matched.sha1.toUpperCase(),
    };
  }

  const autoMatch = available.find((item) => item && item.name === defaultIdentity);
  if (autoMatch) {
    return {
      mode: 'persistent',
      identity: autoMatch.sha1.toUpperCase(),
      displayName: autoMatch.name,
      sha1: autoMatch.sha1.toUpperCase(),
    };
  }

  return { mode: 'ad-hoc', identity: '-', displayName: 'ad-hoc (-)', sha1: null };
}

/**
 * Builds injection-safe `execFileSync('codesign', ...)` argv for signing a staged `.app` bundle.
 * Uses `--` option terminator and omits `--identifier` with `--deep` so nested Electron Frameworks/Helpers
 * keep their own `Info.plist` bundle identifiers while the main bundle uses `dev.batonpass.app`.
 */
export function buildAppCodesignArgs({ appPath, signing }) {
  if (typeof appPath !== 'string' || !appPath.trim() || appPath.includes('\0')) {
    throw new Error('Invalid appPath for codesign');
  }
  const safeIdentity = validateSigningIdentity(signing?.identity);
  return ['--force', '--deep', '--timestamp=none', '--sign', safeIdentity, '--', appPath];
}

function findAvailableCodeSignIdentities() {
  if (process.platform !== 'darwin') return [];
  try {
    const stdout = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 8_000,
    });
    return parseCodeSignIdentities(stdout);
  } catch {
    return [];
  }
}

export const BATONPASS_PLIST_ENTRIES = Object.freeze({
  CFBundleName: 'BatonPass',
  CFBundleDisplayName: 'BatonPass',
  CFBundleExecutable: 'BatonPass',
  CFBundleIdentifier: BATONPASS_BUNDLE_ID,
  CFBundleIconFile: 'BatonPass.icns',
  LSUIElement: false,
  NSHighResolutionCapable: true,
  LSMinimumSystemVersion: '13.0',
  NSMicrophoneUsageDescription:
    'BatonPass 仅在你显式开启隔离 macOS 虚拟麦克风时访问宿主机麦克风，用于虚拟机内的语音 Agent（如 MiniSkydive）。BatonPass accesses the host microphone only when you explicitly enable the isolated macOS virtual microphone for in-VM voice agents such as MiniSkydive.',
});

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatPlistValue(val) {
  if (typeof val === 'boolean') {
    return val ? '<true/>' : '<false/>';
  }
  return `<string>${escapeXml(val)}</string>`;
}

/**
 * Pure XML Info.plist patcher: updates existing top-level keys in place or inserts missing keys
 * right before the closing `</dict>` of the root `<plist><dict>...</dict></plist>` without
 * clobbering unrelated Electron plist entries.
 */
export function patchInfoPlistXml(xml, entries) {
  let out = xml;
  const toInsert = [];

  for (const [key, val] of Object.entries(entries)) {
    const formatted = formatPlistValue(val);
    const existingRe = new RegExp(
      `(<key>${escapeRegExp(key)}<\\/key>\\s*)(?:<string>[\\s\\S]*?<\\/string>|<true\\s*\\/>|<false\\s*\\/>)`,
    );
    if (existingRe.test(out)) {
      out = out.replace(existingRe, (_match, prefix) => `${prefix}${formatted}`);
    } else {
      toInsert.push(`\t<key>${escapeXml(key)}</key>\n\t${formatted}`);
    }
  }

  if (toInsert.length > 0) {
    const closingIdx = out.lastIndexOf('</dict>');
    if (closingIdx === -1) {
      throw new Error('Malformed Info.plist: missing closing </dict>');
    }
    const insertion = `${toInsert.join('\n')}\n`;
    out = `${out.slice(0, closingIdx)}${insertion}${out.slice(closingIdx)}`;
  }

  return out;
}

export function buildLauncherPackageJson() {
  return (
    JSON.stringify(
      {
        name: 'batonpass-macos-launcher',
        version: '0.1.0',
        private: true,
        type: 'module',
        main: './launcher.mjs',
      },
      null,
      2,
    ) + '\n'
  );
}

/**
 * Generates the hot-linked `Contents/Resources/app/launcher.mjs` entry baked into `BatonPass.app`.
 * Pins `WORKSPACE_ROOT` at install time so `npm run build` updates runtime code without touching `.app`.
 */
export function buildLauncherMjs(workspaceRoot) {
  const absRoot = path.resolve(workspaceRoot);
  return `// Auto-generated hot-linked launcher for BatonPass.app (do not edit manually)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WORKSPACE_ROOT = ${JSON.stringify(absRoot)};
const ENTRY_PATH = path.join(WORKSPACE_ROOT, 'apps', 'batonpass', 'dist', 'main', 'index.js');

process.env.BATONPASS_APP_BUNDLE = '1';
process.env.BATONPASS_WORKSPACE_ROOT = WORKSPACE_ROOT;

const hasAppFlag = process.argv.some((arg) => arg === '--app' || arg.startsWith('--app='));
if (!hasAppFlag) {
  process.argv.push('--app');
}

if (!fs.existsSync(ENTRY_PATH)) {
  console.error(
    '[BatonPass.app] Missing compiled workspace entry: ' + ENTRY_PATH + '\\n' +
    'Please build the workspace first:\\n  cd ' + WORKSPACE_ROOT + ' && npm run build',
  );
  process.exit(1);
}

await import(pathToFileURL(ENTRY_PATH).href);
`;
}

function resolveElectronAppBundle() {
  const req = createRequire(import.meta.url);
  const electronPkgDir = path.dirname(req.resolve('electron/package.json'));
  const candidate = path.join(electronPkgDir, 'dist', 'Electron.app');
  if (!fs.existsSync(candidate)) {
    throw new Error(`Electron.app skeleton not found at "${candidate}"`);
  }
  return candidate;
}

export function parseCli(argv) {
  let targetApp = DEFAULT_APP_TARGET;
  let sign = true;
  let signIdentity;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) {
      targetApp = path.resolve(argv[++i]);
    } else if (a.startsWith('--target=')) {
      targetApp = path.resolve(a.slice('--target='.length));
    } else if (a === '--sign-identity') {
      const next = argv[++i];
      if (!next || (next.startsWith('--') && next !== '-')) {
        throw new Error('--sign-identity requires an identity name, SHA-1 hash, or "-"');
      }
      signIdentity = validateSigningIdentity(next);
    } else if (a.startsWith('--sign-identity=')) {
      signIdentity = validateSigningIdentity(a.slice('--sign-identity='.length));
    } else if (a === '--no-sign') {
      sign = false;
    } else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node apps/batonpass/scripts/install-macos-app.mjs [--target /Applications/BatonPass.app] [--sign-identity <name|->] [--no-sign]',
      );
      process.exit(0);
    }
  }
  return { targetApp, sign, ...(signIdentity !== undefined ? { signIdentity } : {}) };
}

export function installMacosApp({
  targetApp = DEFAULT_APP_TARGET,
  sign = true,
  signIdentity,
  availableIdentities,
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('install-macos-app.mjs is only supported on macOS (darwin)');
  }
  const absTarget = path.resolve(targetApp);
  if (!absTarget.endsWith('.app')) {
    throw new Error(`Target path must end with ".app" (got "${absTarget}")`);
  }

  // Resolve and strictly validate signing identity up-front before cloning Electron.app
  const signing = sign
    ? resolveAppSigningIdentity({
        cliIdentity: signIdentity,
        envIdentity: process.env.BATONPASS_CODESIGN_IDENTITY,
        availableIdentities: availableIdentities ?? findAvailableCodeSignIdentities(),
      })
    : { mode: 'none', identity: null, displayName: 'none', sha1: null };

  const parentDir = path.dirname(absTarget);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
  // Resolve OS canonical parent (e.g. macOS /tmp -> /private/tmp), then strictly reject symlink targets (incl. broken symlinks)
  const realParent = fs.realpathSync(parentDir);
  const resolvedTarget = path.join(realParent, path.basename(absTarget));
  try {
    const existingSt = fs.lstatSync(resolvedTarget);
    if (existingSt.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink target "${resolvedTarget}"`);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  const icnsSrc = path.join(appRoot, 'assets', 'BatonPass.icns');
  const tray1x = path.join(appRoot, 'src', 'ui', 'tray-iconTemplate.png');
  const tray2x = path.join(appRoot, 'src', 'ui', 'tray-iconTemplate@2x.png');
  if (!fs.existsSync(icnsSrc) || !fs.existsSync(tray1x) || !fs.existsSync(tray2x)) {
    generateAllIcons();
  }

  const electronApp = resolveElectronAppBundle();
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const stagedApp = path.join(realParent, `.BatonPass.staging-${suffix}.app`);
  const backupApp = path.join(realParent, `.BatonPass.backup-${suffix}.app`);

  try {
    // Use macOS ditto so internal Electron Framework symlinks & Mach-O permissions are preserved identically
    execFileSync('ditto', [electronApp, stagedApp], { stdio: 'inherit' });

    // Rename main executable Electron -> BatonPass
    const macOsDir = path.join(stagedApp, 'Contents', 'MacOS');
    const oldExec = path.join(macOsDir, 'Electron');
    const newExec = path.join(macOsDir, 'BatonPass');
    if (!fs.existsSync(oldExec)) {
      throw new Error(`Expected Electron executable at "${oldExec}"`);
    }
    fs.renameSync(oldExec, newExec);

    // Replace default_app.asar with hot-linked app/ launcher and install BatonPass.icns
    const resourcesDir = path.join(stagedApp, 'Contents', 'Resources');
    const defaultAsar = path.join(resourcesDir, 'default_app.asar');
    if (fs.existsSync(defaultAsar)) {
      fs.rmSync(defaultAsar, { force: true });
    }
    fs.copyFileSync(icnsSrc, path.join(resourcesDir, 'BatonPass.icns'));

    const launcherAppDir = path.join(resourcesDir, 'app');
    fs.mkdirSync(launcherAppDir, { recursive: true });
    fs.writeFileSync(path.join(launcherAppDir, 'package.json'), buildLauncherPackageJson(), 'utf8');
    fs.writeFileSync(path.join(launcherAppDir, 'launcher.mjs'), buildLauncherMjs(repoRoot), 'utf8');

    // Patch Info.plist cleanly and validate with plutil
    const plistPath = path.join(stagedApp, 'Contents', 'Info.plist');
    const originalPlist = fs.readFileSync(plistPath, 'utf8');
    const patchedPlist = patchInfoPlistXml(originalPlist, BATONPASS_PLIST_ENTRIES);
    fs.writeFileSync(plistPath, patchedPlist, 'utf8');
    execFileSync('plutil', ['-lint', plistPath], { stdio: 'inherit' });

    if (sign) {
      const codesignArgs = buildAppCodesignArgs({ appPath: stagedApp, signing });
      execFileSync('codesign', codesignArgs, { stdio: 'inherit' });
    }

    // Atomic swap into place (preserve rollback safety if target exists)
    let backedUp = false;
    if (fs.existsSync(resolvedTarget)) {
      fs.renameSync(resolvedTarget, backupApp);
      backedUp = true;
    }
    try {
      fs.renameSync(stagedApp, resolvedTarget);
    } catch (swapErr) {
      if (backedUp && fs.existsSync(backupApp) && !fs.existsSync(resolvedTarget)) {
        try { fs.renameSync(backupApp, resolvedTarget); } catch {}
      }
      throw swapErr;
    }
    if (backedUp) {
      fs.rmSync(backupApp, { recursive: true, force: true });
    }

    return {
      targetApp: absTarget,
      resolvedTarget,
      signed: sign,
      signMode: signing.mode,
      signingIdentity: sign ? signing.displayName : null,
      signingSha1: sign ? signing.sha1 : null,
      workspaceRoot: repoRoot,
    };
  } catch (err) {
    try {
      if (fs.existsSync(stagedApp)) fs.rmSync(stagedApp, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCli(process.argv.slice(2));
  const res = installMacosApp(cli);
  const signedSummary = !res.signed
    ? 'no (--no-sign)'
    : res.signMode === 'persistent'
      ? `persistent:${res.signingIdentity} (${res.signingSha1?.slice(0, 12)}…)`
      : 'ad-hoc (-)';
  console.log(
    `[app:install] Installed hot-linked BatonPass.app:\n` +
      `  Target:    ${res.targetApp}\n` +
      `  Workspace: ${res.workspaceRoot}\n` +
      `  Signed:    ${signedSummary}\n` +
      `  Launch:    open -a "${res.targetApp}"`,
  );
}
