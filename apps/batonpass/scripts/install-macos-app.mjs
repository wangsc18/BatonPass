#!/usr/bin/env node
/**
 * Hot-linked macOS `.app` bundle installer for BatonPass (`LSUIElement=true`, menu-bar resident).
 *
 * Clones Electron.app skeleton into a sibling staging bundle, renames the binary to `BatonPass`,
 * patches `Contents/Info.plist`, installs `BatonPass.icns`, and writes a thin hot-linked
 * `Contents/Resources/app/launcher.mjs` that loads `<repoRoot>/apps/batonpass/dist/main/index.js`
 * so subsequent `npm run build` runs never invalidate the `.app` code signature.
 *
 * Usage:
 *   node apps/batonpass/scripts/install-macos-app.mjs [--target /Applications/BatonPass.app] [--no-sign]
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

export const BATONPASS_PLIST_ENTRIES = Object.freeze({
  CFBundleName: 'BatonPass',
  CFBundleDisplayName: 'BatonPass',
  CFBundleExecutable: 'BatonPass',
  CFBundleIdentifier: BATONPASS_BUNDLE_ID,
  CFBundleIconFile: 'BatonPass.icns',
  LSUIElement: true,
  NSHighResolutionCapable: true,
  LSMinimumSystemVersion: '13.0',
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

function parseCli(argv) {
  let targetApp = DEFAULT_APP_TARGET;
  let sign = true;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) {
      targetApp = path.resolve(argv[++i]);
    } else if (a.startsWith('--target=')) {
      targetApp = path.resolve(a.slice('--target='.length));
    } else if (a === '--no-sign') {
      sign = false;
    } else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node apps/batonpass/scripts/install-macos-app.mjs [--target /Applications/BatonPass.app] [--no-sign]',
      );
      process.exit(0);
    }
  }
  return { targetApp, sign };
}

export function installMacosApp({ targetApp = DEFAULT_APP_TARGET, sign = true } = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('install-macos-app.mjs is only supported on macOS (darwin)');
  }
  const absTarget = path.resolve(targetApp);
  if (!absTarget.endsWith('.app')) {
    throw new Error(`Target path must end with ".app" (got "${absTarget}")`);
  }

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
      execFileSync('codesign', ['--force', '--deep', '--sign', '-', stagedApp], { stdio: 'inherit' });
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
  console.log(
    `[app:install] Installed hot-linked BatonPass.app:\n` +
      `  Target:    ${res.targetApp}\n` +
      `  Workspace: ${res.workspaceRoot}\n` +
      `  Signed:    ${res.signed ? 'ad-hoc (-)' : 'no (--no-sign)'}\n` +
      `  Launch:    open -a "${res.targetApp}"`,
  );
}
