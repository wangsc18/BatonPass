#!/usr/bin/env node
/**
 * Sets up or inspects a local persistent self-signed macOS Code Signing identity
 * (`BatonPass Local Dev` by default) in the user's login Keychain so rebuilding
 * `batonpass-guest-agent`, `batonpass-vmhost`, and `BatonPass.app` keeps a stable
 * Designated Requirement (`certificate leaf`) and preserves macOS TCC permissions
 * (Accessibility & Screen Recording) across updates.
 *
 * Security invariants:
 * - Private keys (`.key`) and PKCS#12 archives (`.p12`) are ONLY created inside a `0o700`
 *   temporary directory under `os.tmpdir()` with `0o600` permissions, best-effort overwritten
 *   before unlink and deleted in `finally` (note: APFS CoW / SSD wear-leveling may retain
 *   physical blocks), and NEVER written to the repository, logs, or `guest-tools/`.
 * - Random 192-bit PKCS#12 passphrases NEVER appear in CLI argv (`ps`); passed solely via
 *   child env (`openssl -passout env:...`) and private stdin pipe (`/usr/bin/security -i`).
 * - Exported certificates for Guest VM trust contain strictly a single public X.509 PEM block.
 *
 * Usage:
 *   node packages/macos-vm/scripts/setup-codesign.mjs [--check] [--name <CN>] [--json]
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CODESIGN_IDENTITY = 'BatonPass Local Dev';

const OPENSSL_BIN = '/usr/bin/openssl';
const SECURITY_BIN = '/usr/bin/security';
const CODESIGN_BIN = '/usr/bin/codesign';

const CN_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const SHA1_HEX_RE = /^[0-9A-Fa-f]{40}$/;
const PRIVATE_KEY_MARKER_RE = /PRIVATE KEY|BEGIN PKCS|ENCRYPTED/i;

/**
 * Validates a certificate Common Name (`CN`) strictly against RFC 5280 length (`<= 64`)
 * and OpenSSL / CLI injection characters.
 */
export function validateCommonName(rawName) {
  if (typeof rawName !== 'string') {
    throw new Error('Certificate Common Name must be a string');
  }
  const trimmed = rawName.trim();
  if (!trimmed || trimmed === '-' || trimmed.length > 64) {
    throw new Error('Certificate Common Name must be 1..64 characters and not "-"');
  }
  if (!CN_SAFE_RE.test(trimmed)) {
    throw new Error(
      `Invalid Certificate Common Name "${trimmed}": only ASCII letters, digits, spaces, ".", "_", and "-" are permitted`,
    );
  }
  return trimmed;
}

/**
 * Parses stdout of `/usr/bin/security find-identity -v -p codesigning` into unique, valid identities.
 * @param {string} stdout
 * @returns {Array<{ sha1: string, name: string }>}
 */
export function parseCodeSignIdentities(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"\r\n]+)"(.*)$/);
    if (!m) continue;
    const sha1 = m[1].toUpperCase();
    const name = m[2];
    const trailing = m[3] ?? '';
    if (/CSSMERR_|REVOKED|EXPIRED|NOT_TRUSTED/i.test(trailing)) {
      continue;
    }
    if (seen.has(sha1)) continue;
    seen.add(sha1);
    out.push({ sha1, name });
  }
  return out;
}

function isExplicitAdHoc(value) {
  const norm = value.trim().toLowerCase();
  return norm === '-' || norm === 'ad-hoc' || norm === 'adhoc';
}

function assertSafeIdentitySelector(raw, sourceLabel) {
  if (typeof raw !== 'string') {
    throw new Error(`${sourceLabel} signing identity must be a string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${sourceLabel} signing identity`);
  }
  if (trimmed.startsWith('-') && trimmed !== '-') {
    throw new Error(`Invalid ${sourceLabel} signing identity "${trimmed}": cannot start with "-"`);
  }
  return trimmed;
}

function matchAvailableIdentity(selector, availableIdentities) {
  if (!Array.isArray(availableIdentities)) return null;
  const validItems = availableIdentities.filter(
    (item) => item && typeof item.name === 'string' && typeof item.sha1 === 'string' && SHA1_HEX_RE.test(item.sha1),
  );
  if (SHA1_HEX_RE.test(selector)) {
    const upper = selector.toUpperCase();
    return validItems.find((item) => item.sha1.toUpperCase() === upper) ?? null;
  }
  return validItems.find((item) => item.name === selector) ?? null;
}

/**
 * Resolves the effective codesigning identity with deterministic priority:
 * 1. Explicit `cliIdentity` (`--sign-identity`)
 * 2. Explicit `envIdentity` (`BATONPASS_CODESIGN_IDENTITY`)
 * 3. Auto-detected `defaultIdentity` (`BatonPass Local Dev`) in `availableIdentities`
 * 4. Graceful fallback to ad-hoc `-` (zero-friction for open-source contributors)
 */
export function resolveSigningIdentity({
  cliIdentity = null,
  envIdentity = null,
  availableIdentities = [],
  defaultIdentity = DEFAULT_CODESIGN_IDENTITY,
} = {}) {
  const explicitPairs = [
    ['cli', cliIdentity],
    ['env', envIdentity],
  ];

  for (const [source, raw] of explicitPairs) {
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      continue;
    }
    const selector = assertSafeIdentitySelector(String(raw), source);
    if (isExplicitAdHoc(selector)) {
      return {
        mode: 'ad-hoc',
        identity: '-',
        name: null,
        sha1: null,
        source,
      };
    }
    const matched = matchAvailableIdentity(selector, availableIdentities);
    if (!matched) {
      throw new Error(
        `Requested ${source} code-signing identity "${selector}" was not found among valid codesigning identities. ` +
          `Run "npm run setup:codesign" to create "${defaultIdentity}", or pass "--sign-identity -" for ad-hoc signing.`,
      );
    }
    return {
      mode: 'persistent',
      identity: matched.sha1,
      name: matched.name,
      sha1: matched.sha1,
      source,
    };
  }

  const autoMatched = matchAvailableIdentity(defaultIdentity, availableIdentities);
  if (autoMatched) {
    return {
      mode: 'persistent',
      identity: autoMatched.sha1,
      name: autoMatched.name,
      sha1: autoMatched.sha1,
      source: 'auto',
    };
  }

  return {
    mode: 'ad-hoc',
    identity: '-',
    name: null,
    sha1: null,
    source: 'fallback',
  };
}

/**
 * Generates a deterministic OpenSSL config for a 10-year self-signed RSA-2048 Code Signing certificate.
 */
export function buildCodeSignOpenSslConfig(commonName = DEFAULT_CODESIGN_IDENTITY) {
  const safeCn = validateCommonName(commonName);
  return [
    '[ req ]',
    'distinguished_name = req_dn',
    'x509_extensions = codesign_ext',
    'prompt = no',
    '',
    '[ req_dn ]',
    `CN = ${safeCn}`,
    'O = BatonPass Local Development',
    '',
    '[ codesign_ext ]',
    'basicConstraints = critical, CA:false',
    'keyUsage = critical, digitalSignature',
    'extendedKeyUsage = codeSigning',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid:always',
    '',
  ].join('\n');
}

/**
 * Validates that a PEM payload contains STRICTLY a single public X.509 CERTIFICATE block
 * and ZERO private key markers. Fail-closed.
 */
export function validatePublicCertPem(pemText) {
  if (typeof pemText !== 'string') {
    throw new Error('Certificate PEM must be a string');
  }
  const trimmed = pemText.trim();
  if (!trimmed || trimmed.length > 64 * 1024) {
    throw new Error('Certificate PEM is empty or exceeds 64 KiB limit');
  }
  if (PRIVATE_KEY_MARKER_RE.test(trimmed)) {
    throw new Error('SECURITY VIOLATION: Refusing PEM containing private key material');
  }
  const beginCount = (trimmed.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
  const endCount = (trimmed.match(/-----END CERTIFICATE-----/g) ?? []).length;
  const anyBeginCount = (trimmed.match(/-----BEGIN [A-Z0-9 ]+-----/g) ?? []).length;
  if (beginCount !== 1 || endCount !== 1 || anyBeginCount !== 1) {
    throw new Error('Expected strictly a single public X.509 CERTIFICATE PEM block');
  }
  if (!trimmed.startsWith('-----BEGIN CERTIFICATE-----') || !trimmed.endsWith('-----END CERTIFICATE-----')) {
    throw new Error('Malformed X.509 CERTIFICATE PEM boundaries');
  }
  // Cryptographic parse check via Node's built-in X509Certificate
  const x509 = new crypto.X509Certificate(trimmed);
  const sha1 = x509.fingerprint.replace(/:/g, '').toUpperCase();
  if (!SHA1_HEX_RE.test(sha1)) {
    throw new Error('Failed to compute valid SHA-1 fingerprint for exported X.509 certificate');
  }
  return {
    pem: `${trimmed}\n`,
    sha1,
    subject: x509.subject,
  };
}

/**
 * Extracts the single public X.509 PEM certificate matching `expectedSha1` (if given) from a PEM bundle.
 */
export function extractMatchingCertPem(pemBundle, expectedSha1 = null) {
  if (typeof pemBundle !== 'string' || !pemBundle.trim()) {
    throw new Error('Empty certificate PEM output from keychain');
  }
  if (PRIVATE_KEY_MARKER_RE.test(pemBundle)) {
    throw new Error('SECURITY VIOLATION: Keychain export unexpectedly contained private key markers');
  }
  const blocks = pemBundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) {
    throw new Error('No X.509 CERTIFICATE PEM blocks found');
  }
  const targetSha1 = expectedSha1 ? expectedSha1.replace(/:/g, '').toUpperCase() : null;
  for (const block of blocks) {
    const parsed = validatePublicCertPem(block);
    if (!targetSha1 || parsed.sha1 === targetSha1) {
      return parsed;
    }
  }
  throw new Error(`No exported public certificate matched SHA-1 ${targetSha1}`);
}

/**
 * Queries valid macOS code-signing identities in the current user's keychain search list.
 * Always returns `[]` on non-macOS or if keychain lookup is unavailable.
 */
export function listAvailableCodeSignIdentities() {
  if (process.platform !== 'darwin') {
    return [];
  }
  try {
    const out = execFileSync(SECURITY_BIN, ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    return parseCodeSignIdentities(out);
  } catch {
    return [];
  }
}

/**
 * Strictly verifies that the newly imported identity exists in `availableIdentities` with the
 * EXACT expected 40-hex SHA-1 fingerprint (never falls back to matching by Common Name alone).
 */
export function verifyImportedIdentitySha1(availableIdentities, expectedSha1) {
  if (!Array.isArray(availableIdentities) || typeof expectedSha1 !== 'string') {
    return null;
  }
  const normalized = expectedSha1.replace(/:/g, '').trim().toUpperCase();
  if (!SHA1_HEX_RE.test(normalized)) {
    return null;
  }
  return (
    availableIdentities.find(
      (item) =>
        item &&
        typeof item.sha1 === 'string' &&
        SHA1_HEX_RE.test(item.sha1) &&
        item.sha1.toUpperCase() === normalized,
    ) ?? null
  );
}

/**
 * Exports strictly the PUBLIC X.509 certificate PEM for `identityName` from macOS Keychain,
 * verifying exact SHA-1 match (if provided) and rejecting any private key markers.
 */
export function exportPublicCertificatePem(identityName, expectedSha1 = null) {
  if (process.platform !== 'darwin') {
    throw new Error('Public certificate export requires macOS');
  }
  const safeName = assertSafeIdentitySelector(identityName, 'export');
  const out = execFileSync(SECURITY_BIN, ['find-certificate', '-a', '-c', safeName, '-p'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  });
  return extractMatchingCertPem(out, expectedSha1);
}

function resolveLoginKeychainPath() {
  const keychainsDir = path.join(os.homedir(), 'Library', 'Keychains');
  const dbPath = path.join(keychainsDir, 'login.keychain-db');
  if (fs.existsSync(dbPath)) {
    return dbPath;
  }
  const legacyPath = path.join(keychainsDir, 'login.keychain');
  if (fs.existsSync(legacyPath)) {
    return legacyPath;
  }
  return dbPath;
}

function assertSafeSecurityStdinPath(p, label) {
  if (typeof p !== 'string' || !p.startsWith('/') || /["'\\\r\n\0]/.test(p)) {
    throw new Error(`Unsafe ${label} path for security interactive import`);
  }
  return p;
}

function zeroizeAndUnlinkFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isFile() && !st.isSymbolicLink() && st.size > 0) {
      const fd = fs.openSync(filePath, 'r+');
      try {
        const zeros = Buffer.alloc(Math.min(st.size, 64 * 1024), 0);
        let remaining = st.size;
        let pos = 0;
        while (remaining > 0) {
          const chunk = remaining >= zeros.length ? zeros : zeros.subarray(0, remaining);
          fs.writeSync(fd, chunk, 0, chunk.length, pos);
          pos += chunk.length;
          remaining -= chunk.length;
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // Best-effort overwrite before unlink
  }
  try {
    fs.unlinkSync(filePath);
  } catch {}
}

export function parseSetupCli(argv) {
  let checkOnly = false;
  let json = false;
  let help = false;
  let commonName = DEFAULT_CODESIGN_IDENTITY;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--name') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error('--name requires a certificate Common Name value');
      }
      commonName = validateCommonName(next);
    } else if (arg.startsWith('--name=')) {
      const val = arg.slice('--name='.length);
      commonName = validateCommonName(val);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { checkOnly, json, help, commonName };
}

export function setupLocalCodesignIdentity({
  commonName = DEFAULT_CODESIGN_IDENTITY,
  checkOnly = false,
  json = false,
} = {}) {
  const safeCn = validateCommonName(commonName);
  if (process.platform !== 'darwin') {
    const res = {
      ok: true,
      skipped: true,
      exists: false,
      created: false,
      name: safeCn,
      sha1: null,
      reason: `unsupported_platform:${process.platform}`,
    };
    if (json) {
      console.log(JSON.stringify(res));
    } else {
      console.log(`[codesign] Skipping macOS code-signing setup on ${process.platform}.`);
    }
    return res;
  }

  const existingList = listAvailableCodeSignIdentities();
  const existing = existingList.find((id) => id.name === safeCn) ?? null;

  if (checkOnly) {
    const res = {
      ok: true,
      exists: Boolean(existing),
      created: false,
      name: safeCn,
      sha1: existing?.sha1 ?? null,
      identitiesCount: existingList.length,
    };
    if (json) {
      console.log(JSON.stringify(res));
    } else if (existing) {
      console.log(`[codesign] ✅ Persistent identity ready: "${existing.name}" (SHA-1: ${existing.sha1})`);
    } else {
      console.log(
        `[codesign] ℹ️ No persistent identity named "${safeCn}" found (currently falling back to ad-hoc "-").\n` +
          `           Run "npm run setup:codesign" once to create a trusted local certificate.`,
      );
    }
    return res;
  }

  if (existing) {
    const res = {
      ok: true,
      exists: true,
      created: false,
      name: existing.name,
      sha1: existing.sha1,
    };
    if (json) {
      console.log(JSON.stringify(res));
    } else {
      console.log(
        `[codesign] ✅ Persistent identity "${existing.name}" already exists in login Keychain (SHA-1: ${existing.sha1}). Nothing to do.`,
      );
    }
    return res;
  }

  const loginKeychain = assertSafeSecurityStdinPath(resolveLoginKeychainPath(), 'login keychain');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-codesign-'));
  fs.chmodSync(tmpDir, 0o700);
  const cnfPath = path.join(tmpDir, 'codesign.cnf');
  const keyPath = path.join(tmpDir, 'private.key');
  const cerPath = path.join(tmpDir, 'public.cer');
  const p12Path = path.join(tmpDir, 'identity.p12');

  try {
    const tmpSt = fs.lstatSync(tmpDir);
    if (tmpSt.isSymbolicLink() || !tmpSt.isDirectory() || (tmpSt.mode & 0o077) !== 0) {
      throw new Error('Refusing insecure temporary directory for certificate generation');
    }

    // Pre-create sensitive files with strict 0o600 permissions before OpenSSL writes them
    fs.writeFileSync(cnfPath, buildCodeSignOpenSslConfig(safeCn), { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(keyPath, '', { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(p12Path, '', { mode: 0o600, flag: 'wx' });

    // 1. Generate 10-year RSA-2048 self-signed Code Signing certificate
    execFileSync(
      OPENSSL_BIN,
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-sha256',
        '-days',
        '3650',
        '-config',
        cnfPath,
        '-keyout',
        keyPath,
        '-out',
        cerPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    fs.chmodSync(keyPath, 0o600);
    const certInfo = validatePublicCertPem(fs.readFileSync(cerPath, 'utf8'));

    // 2. Pack into password-protected PKCS#12 using 192-bit random passphrase passed ONLY via env (never argv)
    const p12Pass = crypto.randomBytes(24).toString('hex');
    execFileSync(
      OPENSSL_BIN,
      [
        'pkcs12',
        '-export',
        '-inkey',
        keyPath,
        '-in',
        cerPath,
        '-out',
        p12Path,
        '-name',
        safeCn,
        '-passout',
        'env:BATONPASS_P12_PASS',
      ],
      {
        env: { ...process.env, BATONPASS_P12_PASS: p12Pass },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    fs.chmodSync(p12Path, 0o600);

    // 3. Import into login Keychain via `/usr/bin/security -i` stdin pipe (passphrase NEVER appears in ps argv!)
    const safeP12Path = assertSafeSecurityStdinPath(p12Path, 'PKCS#12');
    const importCmd =
      `import "${safeP12Path}" -k "${loginKeychain}" -t agg -f pkcs12 -P "${p12Pass}" -x -T ${CODESIGN_BIN}\n`;
    try {
      execFileSync(SECURITY_BIN, ['-i'], {
        input: importCmd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      // Never rethrow raw child stderr/cmd that could risk echoing stdin
      throw new Error(
        `Failed importing local code-signing identity into ${loginKeychain}. Ensure your login Keychain is unlocked and retry.`,
      );
    }

    // 4. Trust the PUBLIC certificate for codeSign in the user's trust store (prompts Touch ID / password once)
    if (!json) {
      console.log(
        `[codesign] 🔐 Requesting one-time macOS approval to trust "${safeCn}" for local code signing...`,
      );
    }
    execFileSync(
      SECURITY_BIN,
      ['add-trusted-cert', '-p', 'codeSign', '-r', 'trustRoot', '-k', loginKeychain, cerPath],
      { stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit' },
    );

    const updated = listAvailableCodeSignIdentities();
    // P0-6 fail-closed: require EXACT SHA-1 match (NEVER fuzzy fallback by same Common Name!)
    const verified = verifyImportedIdentitySha1(updated, certInfo.sha1);
    if (!verified) {
      const failRes = {
        ok: false,
        exists: false,
        created: false,
        verified: false,
        name: safeCn,
        expectedSha1: certInfo.sha1,
        error: `Imported certificate SHA-1 (${certInfo.sha1}) was not found as a valid trusted codesigning identity in ${loginKeychain}`,
      };
      if (json) {
        console.log(JSON.stringify(failRes));
      }
      throw new Error(failRes.error);
    }

    const finalSha1 = verified.sha1;
    const res = {
      ok: true,
      exists: true,
      created: true,
      verified: true,
      name: safeCn,
      sha1: finalSha1,
    };
    if (json) {
      console.log(JSON.stringify(res));
    } else {
      console.log(
        `[codesign] ✅ Created & verified persistent code-signing identity "${safeCn}" (SHA-1: ${finalSha1}).\n` +
          `           Future builds will automatically use this certificate and preserve macOS TCC permissions!`,
      );
    }
    return res;
  } finally {
    // Best-effort overwrite before unlink and remove temporary 0o700 directory
    // (on APFS/SSD, physical storage blocks may still persist outside user-space control)
    zeroizeAndUnlinkFile(keyPath);
    zeroizeAndUnlinkFile(p12Path);
    zeroizeAndUnlinkFile(cnfPath);
    zeroizeAndUnlinkFile(cerPath);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cli = parseSetupCli(process.argv.slice(2));
    if (cli.help) {
      console.log(
        'Usage: node packages/macos-vm/scripts/setup-codesign.mjs [--check] [--name <CN>] [--json]',
      );
      process.exit(0);
    }
    setupLocalCodesignIdentity(cli);
  } catch (err) {
    console.error(`[codesign] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
