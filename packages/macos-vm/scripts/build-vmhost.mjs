#!/usr/bin/env node
/**
 * Builds the zero-dependency native macOS binaries for `@batonpass/macos-vm`:
 * - `bin/batonpass-clone`  (C POSIX `clonefile(2)` helper)
 * - `bin/batonpass-vmhost` (Swift Apple `Virtualization.framework` host)
 *
 * Usage:
 *   node packages/macos-vm/scripts/build-vmhost.mjs [--no-sign] [--force] [--out-dir <path>]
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
const defaultBinDir = path.join(pkgRoot, 'bin');
const entitlementsPath = path.join(pkgRoot, 'entitlements.plist');

export function parseCli(argv) {
  let sign = true;
  let force = false;
  let outDir = defaultBinDir;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-sign') sign = false;
    else if (arg === '--force') force = true;
    else if (arg === '--out-dir') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error('--out-dir requires a non-empty directory path');
      }
      outDir = path.resolve(next);
    } else if (arg.startsWith('--out-dir=')) {
      const val = arg.slice('--out-dir='.length).trim();
      if (!val) {
        throw new Error('--out-dir requires a non-empty directory path');
      }
      outDir = path.resolve(val);
    }
  }
  return { sign, force, outDir };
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

function buildInstallGuestAgentScript() {
  return `#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_BIN="\${SCRIPT_DIR}/batonpass-guest-agent"
INSTALL_DIR="\${HOME}/Library/Application Support/BatonPassGuest"
INSTALL_BIN="\${INSTALL_DIR}/batonpass-guest-agent"
AGENTS_DIR="\${HOME}/Library/LaunchAgents"
LOGS_DIR="\${HOME}/Library/Logs"
PLIST_PATH="\${AGENTS_DIR}/dev.batonpass.guest-agent.plist"
LABEL="dev.batonpass.guest-agent"
UID_NUM="$(id -u)"

echo ""
echo "======================================================================"
echo "  ⬡  BatonPass Guest Agent — 隔离虚拟 macOS 一键安装器"
echo "======================================================================"
echo ""

if [ ! -f "\${SRC_BIN}" ]; then
  echo "❌ 未找到 batonpass-guest-agent 二进制：\${SRC_BIN}"
  exit 1
fi

if [ -L "\${INSTALL_DIR}" ] || [ -L "\${INSTALL_BIN}" ] || [ -L "\${INSTALL_BIN}.tmp" ] || [ -L "\${PLIST_PATH}" ]; then
  echo "❌ 检测到不安全的符号链接（安装目录/二进制/LaunchAgent plist），已拒绝安装"
  exit 1
fi

mkdir -p "\${INSTALL_DIR}" "\${AGENTS_DIR}" "\${LOGS_DIR}"
chmod 700 "\${INSTALL_DIR}"

cp -f "\${SRC_BIN}" "\${INSTALL_BIN}.tmp"
chmod 755 "\${INSTALL_BIN}.tmp"
mv -f "\${INSTALL_BIN}.tmp" "\${INSTALL_BIN}"

# Re-sign locally if codesign is available so macOS TCC permissions bind cleanly
if command -v codesign >/dev/null 2>&1; then
  codesign --force --sign - --identifier "\${LABEL}" "\${INSTALL_BIN}" >/dev/null 2>&1 || true
fi

cat > "\${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>\${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>\${INSTALL_BIN}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>\${LOGS_DIR}/batonpass-guest-agent.log</string>
  <key>StandardErrorPath</key>
  <string>\${LOGS_DIR}/batonpass-guest-agent.err.log</string>
</dict>
</plist>
EOF
chmod 600 "\${PLIST_PATH}"

launchctl bootout "gui/\${UID_NUM}/\${LABEL}" >/dev/null 2>&1 || true
launchctl bootstrap "gui/\${UID_NUM}" "\${PLIST_PATH}"
launchctl kickstart -k "gui/\${UID_NUM}/\${LABEL}" >/dev/null 2>&1 || true

echo "✅ BatonPass Guest Agent 已安装并启动（开机自启，通过 Apple AF_VSOCK 端口 52910 连接宿主机，零 TCP/SSH 暴露）！"
echo ""
echo "接下来请完成最后 2 步系统权限勾选（已为你自动打开系统设置与访达）："
echo "  1. 在「隐私与安全性 → 辅助功能」点击 + 号，添加并勾选："
echo "       \${INSTALL_BIN}"
echo "  2. 在「隐私与安全性 → 录屏与系统录音」点击 + 号，添加并勾选同一文件。"
echo ""
echo "勾选完成后无需重启，宿主机 BatonPass 顶栏将在 5 秒内自动变为 🟢 MCP 就绪！"
echo "======================================================================"
echo ""

open -R "\${INSTALL_BIN}" >/dev/null 2>&1 || true
open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" >/dev/null 2>&1 || true
sleep 1
open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" >/dev/null 2>&1 || true
`;
}

function buildGuestToolsReadme() {
  return [
    '⬡ BatonPass Tools — 隔离虚拟 macOS Guest Agent 安装说明',
    '======================================================================',
    '',
    '本目录通过 Apple VirtioFS 以「只读」方式挂载在虚拟 macOS 中，用于让宿主机',
    'BatonPass 与外部 MCP Agent（Antigravity / Claude Code / Codex 等）通过',
    'Apple 原生 AF_VSOCK（端口 52910，零 TCP / 零 SSH 暴露）安全协作。',
    '',
    '【安装步骤（仅需一次，约 15 秒）】',
    '1. 双击本目录中的「Install BatonPass Agent.command」；',
    '   （如系统提示未验证开发者，请右键 → 打开 → 仍要打开）',
    '2. 在自动弹出的「系统设置 → 隐私与安全性」中：',
    '   - 「辅助功能」：添加并勾选 ~/Library/Application Support/BatonPassGuest/batonpass-guest-agent',
    '   - 「录屏与系统录音」：添加并勾选同一程序',
    '3. 勾选后无需重启，宿主机 BatonPass 工具栏将在 5 秒内自动变为「🟢 MCP 就绪」！',
    '',
    '【隐私与安全保证】',
    '- 仅使用宿主↔虚拟机点对点 AF_VSOCK，不监听任何网络端口；',
    '- 密码框（AXSecureTextField）与敏感字段在 Guest 侧强制脱敏，绝不传出明文；',
    '- 人类点击宿主机【接管】期间，外部 Agent 立即隐私致盲并撤销操作权；',
    '- 高危终端命令需在宿主机审批卡点击批准后才会执行。',
    '',
  ].join('\n');
}

function ensurePrivateModuleCacheDir() {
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
  return moduleCacheDir;
}

export function buildMacosVmBinaries({ sign = true, force = false, outDir = defaultBinDir } = {}) {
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

  const targetDir = path.resolve(outDir || defaultBinDir);
  try {
    const st = fs.lstatSync(targetDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing unsafe symlink or non-directory --out-dir: ${targetDir}`);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
  }

  const guestToolsDir = path.join(targetDir, 'guest-tools');
  try {
    const st = fs.lstatSync(guestToolsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing unsafe symlink or non-directory guest-tools dir: ${guestToolsDir}`);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    fs.mkdirSync(guestToolsDir, { recursive: true, mode: 0o755 });
  }

  const buildScriptPath = fileURLToPath(import.meta.url);
  const cloneSrc = path.join(pkgRoot, 'Sources', 'batonpass-clone', 'main.c');
  const cloneOut = path.join(targetDir, 'batonpass-clone');
  const swiftDir = path.join(pkgRoot, 'Sources', 'batonpass-vmhost');
  const swiftFiles = fs
    .readdirSync(swiftDir)
    .filter((f) => f.endsWith('.swift'))
    .sort()
    .map((f) => path.join(swiftDir, f));

  if (swiftFiles.length === 0) {
    throw new Error(`No Swift source files found in ${swiftDir}`);
  }
  const vmhostOut = path.join(targetDir, 'batonpass-vmhost');

  const guestSwiftDir = path.join(pkgRoot, 'Sources', 'batonpass-guest-agent');
  const guestSwiftFiles = fs
    .readdirSync(guestSwiftDir)
    .filter((f) => f.endsWith('.swift'))
    .sort()
    .map((f) => path.join(guestSwiftDir, f));
  if (guestSwiftFiles.length === 0) {
    throw new Error(`No Swift source files found in ${guestSwiftDir}`);
  }
  const guestAgentOut = path.join(guestToolsDir, 'batonpass-guest-agent');

  const cloneUpToDate = !force && isBinaryUpToDate(cloneOut, [cloneSrc, buildScriptPath]);
  const vmhostUpToDate = !force && isBinaryUpToDate(vmhostOut, [...swiftFiles, entitlementsPath, buildScriptPath]);
  const guestAgentUpToDate = !force && isBinaryUpToDate(guestAgentOut, [...guestSwiftFiles, buildScriptPath]);

  // 1. Compile C APFS clonefile helper (`batonpass-clone`)
  if (!cloneUpToDate) {
    execFileSync(
      'clang',
      ['-O2', '-Wall', '-Wextra', '-Werror', '-o', cloneOut, cloneSrc],
      { stdio: 'inherit' },
    );
    fs.chmodSync(cloneOut, 0o755);
  }

  const moduleCacheDir = (!vmhostUpToDate || !guestAgentUpToDate) ? ensurePrivateModuleCacheDir() : null;
  const swiftEnv = moduleCacheDir
    ? { ...process.env, CLANG_MODULE_CACHE_PATH: moduleCacheDir }
    : process.env;

  // 2. Compile Swift Apple Virtualization host (`batonpass-vmhost`)
  if (!vmhostUpToDate) {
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
        'QuartzCore',
        '-framework',
        'Foundation',
        '-framework',
        'UniformTypeIdentifiers',
        '-o',
        vmhostOut,
        ...swiftFiles,
      ],
      { stdio: 'inherit', env: swiftEnv },
    );
    fs.chmodSync(vmhostOut, 0o755);
  }

  // 3. Compile Swift macOS Guest Agent (`guest-tools/batonpass-guest-agent`)
  if (!guestAgentUpToDate) {
    execFileSync(
      'swiftc',
      [
        '-O',
        '-target',
        'arm64-apple-macos14.0',
        '-module-cache-path',
        moduleCacheDir,
        '-framework',
        'ScreenCaptureKit',
        '-framework',
        'CoreGraphics',
        '-framework',
        'ApplicationServices',
        '-framework',
        'AppKit',
        '-framework',
        'QuartzCore',
        '-framework',
        'Foundation',
        '-framework',
        'ImageIO',
        '-framework',
        'UniformTypeIdentifiers',
        '-o',
        guestAgentOut,
        ...guestSwiftFiles,
      ],
      { stdio: 'inherit', env: swiftEnv },
    );
    fs.chmodSync(guestAgentOut, 0o755);
  }

  // 4. Generate double-clickable guest installer & README in `<outDir>/guest-tools/`
  const installerPath = path.join(guestToolsDir, 'Install BatonPass Agent.command');
  const readmePath = path.join(guestToolsDir, 'README.txt');
  fs.writeFileSync(installerPath, buildInstallGuestAgentScript(), { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(installerPath, 0o755);
  fs.writeFileSync(readmePath, buildGuestToolsReadme(), { encoding: 'utf8', mode: 0o644 });

  // 5. Ad-hoc codesign all 3 native binaries (unless `--no-sign`)
  let signed = false;
  if (sign) {
    execFileSync('plutil', ['-lint', entitlementsPath], { stdio: 'inherit' });
    execFileSync('codesign', ['--force', '--sign', '-', cloneOut], { stdio: 'inherit' });
    execFileSync(
      'codesign',
      ['--force', '--sign', '-', '--entitlements', entitlementsPath, vmhostOut],
      { stdio: 'inherit' },
    );
    execFileSync(
      'codesign',
      ['--force', '--sign', '-', '--identifier', 'dev.batonpass.guest-agent', guestAgentOut],
      { stdio: 'inherit' },
    );
    signed = true;
  }

  console.log(
    `[macos-vm] Native binaries ready:\n` +
      `  - ${cloneOut}${cloneUpToDate ? ' (cached)' : ''}\n` +
      `  - ${vmhostOut}${vmhostUpToDate ? ' (cached)' : ''} (signed=${signed ? 'ad-hoc+virtualization' : 'no (--no-sign)'})\n` +
      `  - ${guestAgentOut}${guestAgentUpToDate ? ' (cached)' : ''} (guest-tools ready)`,
  );
  return { skipped: false, cloneOut, vmhostOut, guestAgentOut, guestToolsDir, signed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCli(process.argv.slice(2));
  buildMacosVmBinaries(cli);
}
