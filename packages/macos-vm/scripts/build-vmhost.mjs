#!/usr/bin/env node
/**
 * Builds the zero-dependency native macOS binaries for `@batonpass/macos-vm`:
 * - `bin/batonpass-clone`  (C POSIX `clonefile(2)` helper)
 * - `bin/batonpass-vmhost` (Swift Apple `Virtualization.framework` host)
 *
 * Usage:
 *   node packages/macos-vm/scripts/build-vmhost.mjs [--no-sign] [--force] [--out-dir <path>] [--sign-identity <name|->]
 *
 * On non-macOS or non-arm64 hosts, prints an informational skip message and exits 0.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  exportPublicCertificatePem,
  listAvailableCodeSignIdentities,
  resolveSigningIdentity,
  validatePublicCertPem,
} from './setup-codesign.mjs';

export const GUEST_CERT_FILENAME = 'BatonPassLocalDev.cer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const defaultBinDir = path.join(pkgRoot, 'bin');
const entitlementsPath = path.join(pkgRoot, 'entitlements.plist');
const setupCodesignPath = path.join(__dirname, 'setup-codesign.mjs');

export function parseCli(argv) {
  let sign = true;
  let force = false;
  let outDir = defaultBinDir;
  let signIdentity = null;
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
    } else if (arg === '--sign-identity') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error('--sign-identity requires a non-empty identity name, SHA-1, or "-"');
      }
      signIdentity = next.trim();
    } else if (arg.startsWith('--sign-identity=')) {
      const val = arg.slice('--sign-identity='.length).trim();
      if (!val) {
        throw new Error('--sign-identity requires a non-empty identity name, SHA-1, or "-"');
      }
      signIdentity = val;
    }
  }
  return { sign, force, outDir, signIdentity };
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

export function buildInstallGuestAgentScript() {
  return `#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_BIN="\${SCRIPT_DIR}/batonpass-guest-agent"
CERT_SRC="\${SCRIPT_DIR}/${GUEST_CERT_FILENAME}"
INSTALL_DIR="\${HOME}/Library/Application Support/BatonPassGuest"
INSTALL_BIN="\${INSTALL_DIR}/batonpass-guest-agent"
STAGING_BIN="\${INSTALL_BIN}.staging"
AGENTS_DIR="\${HOME}/Library/LaunchAgents"
LOGS_DIR="\${HOME}/Library/Logs"
PLIST_PATH="\${AGENTS_DIR}/dev.batonpass.guest-agent.plist"
LABEL="dev.batonpass.guest-agent"
UID_NUM="$(id -u)"
CERT_SHA1=""

echo ""
echo "======================================================================"
echo "  ⬡  BatonPass Guest Agent — 隔离虚拟 macOS 一键安装器"
echo "======================================================================"
echo ""

if [ ! -f "\${SRC_BIN}" ] || [ -L "\${SRC_BIN}" ]; then
  echo "❌ 未找到合法的 batonpass-guest-agent 二进制：\${SRC_BIN}"
  exit 1
fi

if [ -L "\${INSTALL_DIR}" ] || [ -L "\${INSTALL_BIN}" ] || [ -L "\${STAGING_BIN}" ] || [ -L "\${INSTALL_BIN}.tmp" ] || [ -L "\${PLIST_PATH}" ]; then
  echo "❌ 检测到不安全的符号链接（安装目录/二进制/暂存文件/LaunchAgent plist），已拒绝安装"
  exit 1
fi

# 1. Validate optional public persistent codesign certificate BEFORE importing or staging
LOGIN_KC="\${HOME}/Library/Keychains/login.keychain-db"
if [ ! -f "\${LOGIN_KC}" ]; then
  LOGIN_KC="\${HOME}/Library/Keychains/login.keychain"
fi

if [ -e "\${CERT_SRC}" ] || [ -L "\${CERT_SRC}" ]; then
  if [ -L "\${CERT_SRC}" ] || [ ! -f "\${CERT_SRC}" ]; then
    echo "❌ 检测到不安全的证书文件（符号链接或非常规文件），已拒绝导入：\${CERT_SRC}"
    exit 1
  fi
  if /usr/bin/grep -Eqi "PRIVATE KEY|BEGIN PKCS|ENCRYPTED" "\${CERT_SRC}"; then
    echo "❌ 安全拦截：\${CERT_SRC} 包含私钥标记，已拒绝导入！"
    exit 1
  fi
  CERT_BLOCK_COUNT="$(/usr/bin/grep -c -- '-----BEGIN CERTIFICATE-----' "\${CERT_SRC}" || true)"
  CERT_END_COUNT="$(/usr/bin/grep -c -- '-----END CERTIFICATE-----' "\${CERT_SRC}" || true)"
  ANY_BEGIN_COUNT="$(/usr/bin/grep -c -- '-----BEGIN ' "\${CERT_SRC}" || true)"
  if [ "\${CERT_BLOCK_COUNT}" -ne 1 ] || [ "\${CERT_END_COUNT}" -ne 1 ] || [ "\${ANY_BEGIN_COUNT}" -ne 1 ]; then
    echo "❌ 证书格式校验失败（必须仅包含单个 X.509 公钥证书块）：\${CERT_SRC}"
    exit 1
  fi
  if ! /usr/bin/openssl x509 -in "\${CERT_SRC}" -noout >/dev/null 2>&1; then
    echo "❌ 证书格式校验失败（非有效 X.509 公钥证书）：\${CERT_SRC}"
    exit 1
  fi
  CERT_SHA1="$(/usr/bin/openssl x509 -in "\${CERT_SRC}" -noout -fingerprint -sha1 2>/dev/null | /usr/bin/sed 's/^.*=//; s/://g' | /usr/bin/tr '[:lower:]' '[:upper:]' || true)"
  if [ "\${#CERT_SHA1}" -ne 40 ]; then
    echo "❌ 无法提取有效的 40 位公钥证书 SHA-1：\${CERT_SRC}"
    exit 1
  fi
fi

# 2. Stage incoming binary to .staging FIRST and inspect DR/Identifier BEFORE replacing anything
extract_designated_req() {
  local target="$1"
  if [ ! -f "\${target}" ] || [ -L "\${target}" ]; then
    return 0
  fi
  local raw
  raw="$(/usr/bin/codesign -d -r- -- "\${target}" 2>/dev/null || true)"
  if [ -z "\${raw}" ]; then
    return 0
  fi
  printf '%s\\n' "\${raw}" | /usr/bin/awk '/^(#[[:space:]]*)?designated => /{if (!found) { sub(/^(#[[:space:]]*)?designated => /,""); print; found=1 }}' || true
}

preverify_staged_guest_binary_before_trust() {
  local bin_path="$1"
  local expected_label="$2"
  local is_persistent="$3"
  local expected_cert_sha1="$4"
  local designated_req="$5"

  if [ ! -f "\${bin_path}" ] || [ -L "\${bin_path}" ]; then
    echo "❌ 预检失败：目标不是常规文件：\${bin_path}"
    return 1
  fi

  local id_out
  id_out="$(/usr/bin/codesign -dv -- "\${bin_path}" 2>&1 | /usr/bin/awk '/^Identifier=/{sub(/^Identifier=/,""); print}' || true)"
  if [ "\${id_out}" != "\${expected_label}" ]; then
    echo "❌ 预检失败：Identifier 不匹配（期望 \${expected_label}，实际 \${id_out:-<empty>}），未改动钥匙串或旧版程序"
    return 1
  fi

  if [ "\${#expected_cert_sha1}" -eq 40 ] && [ "\${is_persistent}" -ne 1 ]; then
    echo "❌ 预检失败：目录包含持久公钥证书但暂存二进制非持久签名，已拒绝降级安装（未改动钥匙串或旧版程序）"
    return 1
  fi
  if [ "\${is_persistent}" -eq 1 ] && [ "\${#expected_cert_sha1}" -ne 40 ]; then
    echo "❌ 预检失败：持久签名二进制缺少配套公钥证书 SHA-1，已中止安装（未改动钥匙串或旧版程序）"
    return 1
  fi

  if [ "\${is_persistent}" -eq 1 ]; then
    local matched_binding=0
    local dr_leaf_sha1=""
    dr_leaf_sha1="$(printf '%s\\n' "\${designated_req}" | /usr/bin/sed -nE 's/.*certificate leaf[[:space:]]*=[[:space:]]*H"([0-9A-Fa-f]{40})".*/\\1/p' | /usr/bin/tr '[:lower:]' '[:upper:]' || true)"
    if [ -n "\${dr_leaf_sha1}" ]; then
      if [ "\${dr_leaf_sha1}" != "\${expected_cert_sha1}" ]; then
        echo "❌ 预检失败：暂存二进制指定要求中的叶证书 SHA-1（\${dr_leaf_sha1}）与公钥证书（\${expected_cert_sha1}）不一致，未改动钥匙串或旧版程序！"
        return 1
      fi
      matched_binding=1
    fi

    local ext_dir
    ext_dir="$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/batonpass-cert-precheck.XXXXXX")"
    /usr/bin/codesign -d --extract-certificates="\${ext_dir}/c" -- "\${bin_path}" >/dev/null 2>&1 || true
    if [ -f "\${ext_dir}/c0" ]; then
      local embedded_sha1=""
      embedded_sha1="$(/usr/bin/openssl x509 -inform DER -in "\${ext_dir}/c0" -noout -fingerprint -sha1 2>/dev/null | /usr/bin/sed 's/^.*=//; s/://g' | /usr/bin/tr '[:lower:]' '[:upper:]' || true)"
      rm -rf "\${ext_dir}"
      if [ "\${embedded_sha1}" != "\${expected_cert_sha1}" ]; then
        echo "❌ 预检失败：暂存二进制内嵌签名叶证书 SHA-1（\${embedded_sha1:-<empty>}）与公钥证书（\${expected_cert_sha1}）不一致，未改动钥匙串或旧版程序！"
        return 1
      fi
      matched_binding=1
    else
      rm -rf "\${ext_dir}"
    fi

    if [ "\${matched_binding}" -ne 1 ]; then
      echo "❌ 预检失败：无法在信任证书前证实暂存二进制绑定到目标公钥证书（\${expected_cert_sha1}），已中止安装并保留旧版！"
      return 1
    fi
  fi
  return 0
}

verify_staged_guest_binary() {
  local bin_path="$1"
  local expected_label="$2"
  local is_persistent="$3"
  local expected_cert_sha1="$4"

  if [ ! -f "\${bin_path}" ] || [ -L "\${bin_path}" ]; then
    echo "❌ 暂存校验失败：目标不是常规文件：\${bin_path}"
    return 1
  fi

  local id_out
  id_out="$(/usr/bin/codesign -dv -- "\${bin_path}" 2>&1 | /usr/bin/awk '/^Identifier=/{sub(/^Identifier=/,""); print}' || true)"
  if [ "\${id_out}" != "\${expected_label}" ]; then
    echo "❌ 暂存校验失败：Identifier 不匹配（期望 \${expected_label}，实际 \${id_out:-<empty>}）"
    return 1
  fi

  # Prevent silent downgrade from persistent cert to ad-hoc when BatonPassLocalDev.cer is present
  if [ "\${#expected_cert_sha1}" -eq 40 ] && [ "\${is_persistent}" -ne 1 ]; then
    echo "❌ 暂存校验失败：存在持久公钥证书但安装包为非持久签名，已拒绝降级安装"
    return 1
  fi

  if [ "\${is_persistent}" -eq 1 ]; then
    if [ "\${#expected_cert_sha1}" -ne 40 ]; then
      echo "❌ 暂存校验失败：持久签名二进制缺少配套公钥证书 SHA-1，已拒绝安装"
      return 1
    fi
    if ! /usr/bin/codesign --verify --strict -R "=identifier \\"\${expected_label}\\" and certificate leaf = H\\"\${expected_cert_sha1}\\"" -- "\${bin_path}" >/dev/null 2>&1; then
      echo "❌ 暂存校验失败：持久代码签名严格验签、Identifier 或签名证书 SHA-1（\${expected_cert_sha1}）不匹配，已保留原安装版本未作改动！"
      return 1
    fi
  else
    if ! /usr/bin/codesign --verify --strict -R "=identifier \\"\${expected_label}\\"" -- "\${bin_path}" >/dev/null 2>&1; then
      echo "❌ 暂存校验失败：签名完整性或 Identifier 校验未通过，已保留原安装版本未作改动！"
      return 1
    fi
  fi
  return 0
}

mkdir -p "\${INSTALL_DIR}" "\${AGENTS_DIR}" "\${LOGS_DIR}"
chmod 700 "\${INSTALL_DIR}"

cleanup_staging() {
  rm -f "\${STAGING_BIN}" 2>/dev/null || true
}
trap cleanup_staging EXIT

rm -f "\${STAGING_BIN}"
cp -f "\${SRC_BIN}" "\${STAGING_BIN}"
chmod 755 "\${STAGING_BIN}"

OLD_REQ="$(extract_designated_req "\${INSTALL_BIN}")"
NEW_REQ="$(extract_designated_req "\${STAGING_BIN}")"

OLD_IS_PERSISTENT=0
OLD_IS_ADHOC=0
NEW_IS_PERSISTENT=0
case "\${OLD_REQ}" in
  *"certificate leaf"*|*"certificate root"*) OLD_IS_PERSISTENT=1 ;;
esac
case "\${OLD_REQ}" in
  *"cdhash"*) OLD_IS_ADHOC=1 ;;
esac
case "\${NEW_REQ}" in
  *"certificate leaf"*|*"certificate root"*) NEW_IS_PERSISTENT=1 ;;
esac

# Fail-closed pre-verification BEFORE touching login Keychain trust settings!
if ! preverify_staged_guest_binary_before_trust "\${STAGING_BIN}" "\${LABEL}" "\${NEW_IS_PERSISTENT}" "\${CERT_SHA1}" "\${NEW_REQ}"; then
  rm -f "\${STAGING_BIN}"
  exit 1
fi

# 3. Trust public persistent certificate (if present & not yet trusted) ONLY after pre-check passed
CERT_TRUSTED_THIS_RUN=0
if [ "\${#CERT_SHA1}" -eq 40 ]; then
  KC_CERTS="$(/usr/bin/security find-certificate -a -Z "\${LOGIN_KC}" 2>/dev/null || true)"
  CERT_ALREADY_TRUSTED=0
  if printf '%s\\n' "\${KC_CERTS}" | /usr/bin/grep -Fi "SHA-1 hash: \${CERT_SHA1}" >/dev/null 2>&1; then
    if /usr/bin/security verify-cert -L -q -p codeSign -c "\${CERT_SRC}" >/dev/null 2>&1; then
      CERT_ALREADY_TRUSTED=1
    fi
  fi
  if [ "\${CERT_ALREADY_TRUSTED}" -eq 1 ]; then
    echo "🔐 持久代码签名公钥证书已在钥匙串中受信任（SHA-1: \${CERT_SHA1}），跳过重复导入。"
  else
    echo "🔐 正在导入并信任本地代码签名公钥证书（仅公钥，首次可能需要输入虚拟 macOS 登录密码）..."
    /usr/bin/security add-trusted-cert -p codeSign -r trustRoot -k "\${LOGIN_KC}" "\${CERT_SRC}"
    CERT_TRUSTED_THIS_RUN=1
    echo "✅ 公钥证书已受信任（SHA-1: \${CERT_SHA1}）。"
  fi
fi

# 4. Strictly verify staged binary (full Mach-O integrity + Identifier + cert leaf SHA-1) BEFORE swap!
if ! verify_staged_guest_binary "\${STAGING_BIN}" "\${LABEL}" "\${NEW_IS_PERSISTENT}" "\${CERT_SHA1}"; then
  if [ "\${CERT_TRUSTED_THIS_RUN}" -eq 1 ] && [ "\${#CERT_SHA1}" -eq 40 ]; then
    echo "↩️ 正在回滚本次新增的证书信任设置（SHA-1: \${CERT_SHA1}）..."
    /usr/bin/security remove-trusted-cert "\${CERT_SRC}" >/dev/null 2>&1 || true
    /usr/bin/security delete-certificate -Z "\${CERT_SHA1}" "\${LOGIN_KC}" >/dev/null 2>&1 || true
  fi
  rm -f "\${STAGING_BIN}"
  exit 1
fi

# 5. All signature, identifier, and certificate SHA-1 checks passed -> atomic swap!
mv -f "\${STAGING_BIN}" "\${INSTALL_BIN}"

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

if [ "\${NEW_IS_PERSISTENT}" -eq 1 ] && [ "\${OLD_IS_PERSISTENT}" -eq 1 ] && [ "\${OLD_REQ}" = "\${NEW_REQ}" ]; then
  echo "✅ 持久证书匹配，辅助功能与录屏权限已自动保留，无需重勾！"
  echo "   宿主机 BatonPass 顶栏将在数秒内自动重连为 🟢 MCP 就绪。"
  echo "======================================================================"
  echo ""
elif [ "\${NEW_IS_PERSISTENT}" -eq 1 ]; then
  if [ "\${OLD_IS_ADHOC}" -eq 1 ] || [ "\${OLD_IS_PERSISTENT}" -eq 1 ]; then
    /usr/bin/tccutil reset Accessibility "\${LABEL}" >/dev/null 2>&1 || true
    /usr/bin/tccutil reset ScreenCapture "\${LABEL}" >/dev/null 2>&1 || true
    if [ "\${OLD_IS_ADHOC}" -eq 1 ]; then
      echo "🎉 已切换持久证书签名！这是最后一次勾选权限，以后升级不再掉权！"
    else
      echo "🔄 检测到持久签名证书已更换，已清理旧证书 TCC 授权。重新勾选本次权限后，后续升级不再掉权！"
    fi
  else
    echo "🎉 已启用持久证书签名！完成本次勾选后，以后升级不再掉权！"
  fi
  echo ""
  echo "请完成以下 2 步系统权限勾选（已为你自动打开系统设置与访达）："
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
else
  echo "接下来请完成最后 2 步系统权限勾选（已为你自动打开系统设置与访达）："
  echo "  1. 在「隐私与安全性 → 辅助功能」点击 + 号，添加并勾选："
  echo "       \${INSTALL_BIN}"
  echo "  2. 在「隐私与安全性 → 录屏与系统录音」点击 + 号，添加并勾选同一文件。"
  echo ""
  echo "💡 提示：在宿主机运行一次 \"npm run setup:codesign\" 创建本地持久签名证书，以后升级可自动保留权限免重勾。"
  echo "勾选完成后无需重启，宿主机 BatonPass 顶栏将在 5 秒内自动变为 🟢 MCP 就绪！"
  echo "======================================================================"
  echo ""
  open -R "\${INSTALL_BIN}" >/dev/null 2>&1 || true
  open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" >/dev/null 2>&1 || true
  sleep 1
  open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" >/dev/null 2>&1 || true
fi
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

export function buildMacosVmBinaries({
  sign = true,
  force = false,
  outDir = defaultBinDir,
  signIdentity = null,
} = {}) {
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
  const guestAgentSources = fs
    .readdirSync(guestSwiftDir)
    .filter((f) => f.endsWith('.swift'))
    .sort()
    .map((f) => path.join(guestSwiftDir, f));
  for (const requiredFile of ['FileExportBridge.swift', 'TrajectoryRecorder.swift']) {
    const expectedPath = path.join(guestSwiftDir, requiredFile);
    if (!guestAgentSources.includes(expectedPath)) {
      throw new Error(`Missing required guest-agent source file: ${expectedPath}`);
    }
  }
  const guestSwiftFiles = guestAgentSources;
  if (guestSwiftFiles.length === 0) {
    throw new Error(`No Swift source files found in ${guestSwiftDir}`);
  }
  const guestAgentOut = path.join(guestToolsDir, 'batonpass-guest-agent');

  const cloneUpToDate = !force && isBinaryUpToDate(cloneOut, [cloneSrc, buildScriptPath, setupCodesignPath]);
  const vmhostUpToDate = !force && isBinaryUpToDate(vmhostOut, [...swiftFiles, entitlementsPath, buildScriptPath, setupCodesignPath]);
  const guestAgentUpToDate = !force && isBinaryUpToDate(guestAgentOut, [...guestSwiftFiles, buildScriptPath, setupCodesignPath]);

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

  // 5. Codesign all 3 native binaries with stable identifiers (persistent local cert if available, else ad-hoc `-`)
  let signed = false;
  let signing = { mode: 'unsigned', identity: null, name: null, sha1: null, source: 'no-sign' };
  const guestCertPath = path.join(guestToolsDir, GUEST_CERT_FILENAME);

  // Guard against symlink at guestCertPath before writing or removing
  try {
    const certSt = fs.lstatSync(guestCertPath);
    if (certSt.isSymbolicLink() || !certSt.isFile()) {
      throw new Error(`Refusing unsafe symlink or non-regular file at ${guestCertPath}`);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  if (sign) {
    const availableIdentities = listAvailableCodeSignIdentities();
    signing = resolveSigningIdentity({
      cliIdentity: signIdentity,
      envIdentity: process.env.BATONPASS_CODESIGN_IDENTITY ?? null,
      availableIdentities,
    });
    const baseSignArgs =
      signing.mode === 'persistent'
        ? ['--force', '--sign', signing.identity, '--timestamp=none']
        : ['--force', '--sign', '-'];

    execFileSync('plutil', ['-lint', entitlementsPath], { stdio: 'inherit' });
    execFileSync(
      '/usr/bin/codesign',
      [...baseSignArgs, '--identifier', 'dev.batonpass.clone', '--', cloneOut],
      { stdio: 'inherit' },
    );
    execFileSync(
      '/usr/bin/codesign',
      [
        ...baseSignArgs,
        '--identifier',
        'dev.batonpass.vmhost',
        '--entitlements',
        entitlementsPath,
        '--',
        vmhostOut,
      ],
      { stdio: 'inherit' },
    );
    execFileSync(
      '/usr/bin/codesign',
      [...baseSignArgs, '--identifier', 'dev.batonpass.guest-agent', '--', guestAgentOut],
      { stdio: 'inherit' },
    );
    signed = true;

    if (signing.mode === 'persistent') {
      // Export ONLY the public X.509 certificate (0 private keys!) for Guest VM trust
      const exported = exportPublicCertificatePem(signing.name, signing.sha1);
      const verified = validatePublicCertPem(exported.pem);
      fs.writeFileSync(guestCertPath, verified.pem, { encoding: 'utf8', mode: 0o644 });
      fs.chmodSync(guestCertPath, 0o644);
    } else if (fs.existsSync(guestCertPath)) {
      fs.unlinkSync(guestCertPath);
    }
  } else if (fs.existsSync(guestCertPath)) {
    fs.unlinkSync(guestCertPath);
  }

  const signModeLabel =
    !signed
      ? 'no (--no-sign)'
      : signing.mode === 'persistent'
        ? `persistent:${signing.name}`
        : 'ad-hoc';

  console.log(
    `[macos-vm] Native binaries ready (signing=${signModeLabel}):\n` +
      `  - ${cloneOut}${cloneUpToDate ? ' (cached)' : ''}\n` +
      `  - ${vmhostOut}${vmhostUpToDate ? ' (cached)' : ''} (signed=${signModeLabel}+virtualization)\n` +
      `  - ${guestAgentOut}${guestAgentUpToDate ? ' (cached)' : ''} (guest-tools ready${signing.mode === 'persistent' ? `, cert=${GUEST_CERT_FILENAME}` : ''})`,
  );
  return {
    skipped: false,
    cloneOut,
    vmhostOut,
    guestAgentOut,
    guestToolsDir,
    guestCertPath: signing.mode === 'persistent' ? guestCertPath : null,
    signed,
    signingMode: signing.mode,
    signingIdentityName: signing.name,
    signingSha1: signing.sha1,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCli(process.argv.slice(2));
  buildMacosVmBinaries(cli);
}
