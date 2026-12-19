#!/usr/bin/env node
/**
 * Builds the zero-dependency native macOS binaries for `@batonpass/macos-vm`:
 * - `bin/batonpass-clone`  (C POSIX `clonefile(2)` helper)
 * - `bin/batonpass-vmhost` (Swift Apple `Virtualization.framework` host)
 *
 * Usage:
 *   node packages/macos-vm/scripts/build-vmhost.mjs [--no-sign]
 *
 * On non-macOS or non-arm64 hosts, prints an informational skip message and exits 0.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const binDir = path.join(pkgRoot, 'bin');
const entitlementsPath = path.join(pkgRoot, 'entitlements.plist');

function parseCli(argv) {
  let sign = true;
  let force = false;
  for (const arg of argv) {
    if (arg === '--no-sign') sign = false;
    else if (arg === '--force') force = true;
  }
  return { sign, force };
}

function isBinaryUpToDate(binPath, inputFiles) {
  if (!fs.existsSync(binPath)) return false;
  const binMtime = fs.statSync(binPath).mtimeMs;
  for (const f of inputFiles) {
    if (!fs.existsSync(f)) return false;
    if (fs.statSync(f).mtimeMs > binMtime) return false;
  }
  return true;
}

function commandExists(bin) {
  try {
    execFileSync('which', [bin], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function buildMacosVmBinaries({ sign = true, force = false } = {}) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    console.log(
      `[macos-vm] Skipping native Apple Virtualization build on ${process.platform}/${process.arch} (requires darwin/arm64).`,
    );
    return { skipped: true, reason: `unsupported_platform:${process.platform}/${process.arch}` };
  }

  if (!commandExists('clang') || !commandExists('swiftc')) {
    console.error(
      '[macos-vm] Missing Apple Command Line Tools (clang/swiftc). Install with: xcode-select --install',
    );
    process.exit(1);
  }

  fs.mkdirSync(binDir, { recursive: true });

  const buildScriptPath = fileURLToPath(import.meta.url);
  const cloneSrc = path.join(pkgRoot, 'Sources', 'batonpass-clone', 'main.c');
  const cloneOut = path.join(binDir, 'batonpass-clone');
  const swiftDir = path.join(pkgRoot, 'Sources', 'batonpass-vmhost');
  const swiftFiles = fs
    .readdirSync(swiftDir)
    .filter((f) => f.endsWith('.swift'))
    .sort()
    .map((f) => path.join(swiftDir, f));

  if (swiftFiles.length === 0) {
    throw new Error(`No Swift source files found in ${swiftDir}`);
  }
  const vmhostOut = path.join(binDir, 'batonpass-vmhost');

  const cloneUpToDate = !force && isBinaryUpToDate(cloneOut, [cloneSrc, buildScriptPath]);
  const vmhostUpToDate = !force && isBinaryUpToDate(vmhostOut, [...swiftFiles, entitlementsPath, buildScriptPath]);

  // 1. Compile C APFS clonefile helper (`bin/batonpass-clone`)
  if (!cloneUpToDate) {
    execFileSync(
      'clang',
      ['-O2', '-Wall', '-Wextra', '-Werror', '-o', cloneOut, cloneSrc],
      { stdio: 'inherit' },
    );
    fs.chmodSync(cloneOut, 0o755);
  }

  // 2. Compile Swift Apple Virtualization host (`bin/batonpass-vmhost`)
  if (!vmhostUpToDate) {
    // Use per-user 0o700 tmpdir (`os.tmpdir()`, macOS `/var/folders/.../T`) instead of world-writable `/tmp`
    const moduleCacheDir = path.join(os.tmpdir(), `batonpass-swift-module-cache-${process.getuid?.() ?? 'user'}`);
    try {
      const existingSt = fs.lstatSync(moduleCacheDir);
      if (existingSt.isSymbolicLink() || !existingSt.isDirectory()) {
        throw new Error(`Refusing unsafe Swift module cache path: ${moduleCacheDir}`);
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
      fs.mkdirSync(moduleCacheDir, { recursive: true, mode: 0o700 });
    }
    const swiftEnv = {
      ...process.env,
      CLANG_MODULE_CACHE_PATH: moduleCacheDir,
    };
    execFileSync(
      'swiftc',
      [
        '-O',
        '-target',
        'arm64-apple-macos14.0',
        '-module-cache-path',
        moduleCacheDir,
        '-framework',
        'Virtualization',
        '-framework',
        'AppKit',
        '-framework',
        'Foundation',
        '-o',
        vmhostOut,
        ...swiftFiles,
      ],
      { stdio: 'inherit', env: swiftEnv },
    );
    fs.chmodSync(vmhostOut, 0o755);
  }

  // 3. Ad-hoc codesign with `com.apple.security.virtualization` entitlement (unless `--no-sign`)
  let signed = false;
  if (sign) {
    execFileSync('plutil', ['-lint', entitlementsPath], { stdio: 'inherit' });
    execFileSync('codesign', ['--force', '--sign', '-', cloneOut], { stdio: 'inherit' });
    execFileSync(
      'codesign',
      ['--force', '--sign', '-', '--entitlements', entitlementsPath, vmhostOut],
      { stdio: 'inherit' },
    );
    signed = true;
  }

  console.log(
    `[macos-vm] Native binaries ready:\n` +
      `  - ${cloneOut}${cloneUpToDate ? ' (cached)' : ''}\n` +
      `  - ${vmhostOut}${vmhostUpToDate ? ' (cached)' : ''} (signed=${signed ? 'ad-hoc+virtualization' : 'no (--no-sign)'})`,
  );
  return { skipped: false, cloneOut, vmhostOut, signed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCli(process.argv.slice(2));
  buildMacosVmBinaries(cli);
}
