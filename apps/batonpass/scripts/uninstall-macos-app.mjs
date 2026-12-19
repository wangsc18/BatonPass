#!/usr/bin/env node
/**
 * Safe uninstaller for hot-linked macOS `BatonPass.app`.
 *
 * Refuses symlinks and verifies `Contents/Info.plist` carries `dev.batonpass.app`
 * before removing the target `.app` bundle. Preserves `~/.batonpass` unless `--purge-data` is passed.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BATONPASS_BUNDLE_ID, DEFAULT_APP_TARGET } from './install-macos-app.mjs';

function parseCli(argv) {
  let targetApp = DEFAULT_APP_TARGET;
  let purgeData = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) targetApp = path.resolve(argv[++i]);
    else if (a.startsWith('--target=')) targetApp = path.resolve(a.slice('--target='.length));
    else if (a === '--purge-data') purgeData = true;
  }
  return { targetApp, purgeData };
}

export function uninstallMacosApp({ targetApp = DEFAULT_APP_TARGET, purgeData = false } = {}) {
  const absTarget = path.resolve(targetApp);
  if (!absTarget.endsWith('.app')) {
    throw new Error(`Refusing to uninstall non-.app path: "${absTarget}"`);
  }
  let st;
  try {
    st = fs.lstatSync(absTarget);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { removed: false, targetApp: absTarget };
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to remove symlink or non-directory target: "${absTarget}"`);
  }
  const plistPath = path.join(absTarget, 'Contents', 'Info.plist');
  if (!fs.existsSync(plistPath)) {
    throw new Error(`Missing Info.plist in "${absTarget}"; refusing to remove`);
  }
  const plist = fs.readFileSync(plistPath, 'utf8');
  if (!plist.includes(`<string>${BATONPASS_BUNDLE_ID}</string>`)) {
    throw new Error(`Target "${absTarget}" does not match bundle id "${BATONPASS_BUNDLE_ID}"; refusing to remove`);
  }

  fs.rmSync(absTarget, { recursive: true, force: true });

  if (purgeData) {
    const dataDir = path.join(os.homedir(), '.batonpass');
    if (fs.existsSync(dataDir) && !fs.lstatSync(dataDir).isSymbolicLink()) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
  return { removed: true, targetApp: absTarget, purgedData: purgeData };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCli(process.argv.slice(2));
  const res = uninstallMacosApp(cli);
  if (res.removed) {
    console.log(`[app:uninstall] Removed ${res.targetApp}`);
  } else {
    console.log(`[app:uninstall] Nothing to remove at ${res.targetApp}`);
  }
}
