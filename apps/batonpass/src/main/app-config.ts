import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RealWebSiteId, SeatPolicyMode } from '@batonpass/protocol';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from '@batonpass/core';

export const DEFAULT_APP_STATE_DIR = DEFAULT_USER_STATE_DIR;
export const DEFAULT_APP_CONFIG_PATH = path.join(DEFAULT_APP_STATE_DIR, 'config.json');
export const DEFAULT_APP_USERDATA_DIR = path.join(DEFAULT_APP_STATE_DIR, 'app-userdata');

const VALID_REAL_WEB_SITES = new Set<RealWebSiteId>(['github', 'notion', 'figma']);
export const DEFAULT_APP_SITES: readonly RealWebSiteId[] = ['github', 'notion', 'figma'];
const MAX_CONFIG_BYTES = 16 * 1024;

export interface BatonPassAppConfig {
  policyMode: SeatPolicyMode;
  sites: RealWebSiteId[];
}

export function getDefaultAppConfig(): BatonPassAppConfig {
  return {
    policyMode: 'open-web',
    sites: [...DEFAULT_APP_SITES],
  };
}

export function normalizeAppConfig(raw: unknown): BatonPassAppConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return getDefaultAppConfig();
  }
  const obj = raw as Record<string, unknown>;
  const policyMode: SeatPolicyMode = obj.policyMode === 'strict' ? 'strict' : 'open-web';
  const sitesRaw = Array.isArray(obj.sites) ? obj.sites : DEFAULT_APP_SITES;
  const dedup = new Set<RealWebSiteId>();
  for (const s of sitesRaw) {
    if (typeof s === 'string') {
      const low = s.trim().toLowerCase() as RealWebSiteId;
      if (VALID_REAL_WEB_SITES.has(low)) {
        dedup.add(low);
      }
    }
  }
  const sites = dedup.size > 0 ? [...dedup] : [...DEFAULT_APP_SITES];
  return { policyMode, sites };
}

function assertOwnedPrivateStats(st: fs.Stats, targetPath: string, kind: 'dir' | 'file'): void {
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink at "${targetPath}"`);
  }
  if (kind === 'dir' && !st.isDirectory()) {
    throw new Error(`Expected directory at "${targetPath}"`);
  }
  if (kind === 'file' && !st.isFile()) {
    throw new Error(`Expected regular file at "${targetPath}"`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Unexpected owner uid=${st.uid} for "${targetPath}"`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(
      `Insecure permissions (mode 0${(st.mode & 0o777).toString(8)}) on "${targetPath}"; expected private 0700/0600`,
    );
  }
}

/**
 * Ensures a private user directory exists with strict `0o700` permissions, owned by current UID,
 * and not a symlink. Delegates directly to `@batonpass/core`'s `ensurePrivateUserDir`.
 */
export function ensureSecurePrivateDir(dirPath: string): string {
  return ensurePrivateUserDir(dirPath);
}

/**
 * Ensures the fixed private `userData` directory (`~/.batonpass/app-userdata`) for `--app` mode
 * so `app.requestSingleInstanceLock()` works reliably across launches.
 */
export function ensureSecureAppUserDataDir(baseDir = DEFAULT_APP_STATE_DIR): string {
  const parent = ensureSecurePrivateDir(baseDir);
  return ensureSecurePrivateDir(path.join(parent, 'app-userdata'));
}

/**
 * Reads `~/.batonpass/config.json` with strict non-symlink, owner, and `0o600` permission verification.
 * Returns defaults if the directory or file does not yet exist; throws on security violations.
 */
export function readAppConfig(configPath = DEFAULT_APP_CONFIG_PATH): BatonPassAppConfig {
  const absConfig = path.resolve(configPath);
  const parentDir = path.dirname(absConfig);

  try {
    const parentSt = fs.lstatSync(parentDir);
    assertOwnedPrivateStats(parentSt, parentDir, 'dir');
  } catch (err) {
    if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return getDefaultAppConfig();
    }
    throw err;
  }

  try {
    const fileSt = fs.lstatSync(absConfig);
    assertOwnedPrivateStats(fileSt, absConfig, 'file');
  } catch (err) {
    if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return getDefaultAppConfig();
    }
    throw err;
  }

  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(absConfig, fs.constants.O_RDONLY | noFollowFlag);
  try {
    const fdSt = fs.fstatSync(fd);
    assertOwnedPrivateStats(fdSt, absConfig, 'file');
    if (fdSt.size > MAX_CONFIG_BYTES) {
      throw new Error(`Config file "${absConfig}" exceeds ${MAX_CONFIG_BYTES} bytes`);
    }
    const rawText = fs.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(rawText) as unknown;
    return normalizeAppConfig(parsed);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Atomically writes `~/.batonpass/config.json` (`0o600`) after validating parent directory
 * and rejecting symlink targets (temp file `O_EXCL|O_NOFOLLOW` + atomic `renameSync`).
 */
export function writeAppConfig(
  config: BatonPassAppConfig,
  configPath = DEFAULT_APP_CONFIG_PATH,
): BatonPassAppConfig {
  const normalized = normalizeAppConfig(config);
  const absConfig = path.resolve(configPath);
  const parentDir = ensureSecurePrivateDir(path.dirname(absConfig));

  try {
    const existingSt = fs.lstatSync(absConfig);
    assertOwnedPrivateStats(existingSt, absConfig, 'file');
  } catch (err) {
    if (!err || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  const tmpPath = path.join(
    parentDir,
    `.config.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag;
  const payload = JSON.stringify(normalized, null, 2) + '\n';

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, absConfig);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }

  return normalized;
}

/**
 * Extracts CLI arguments from `process.argv` accurately for BOTH:
 * - Packaged `.app` bundle (`process.defaultApp` is falsy): user flags start at `argv[1]`.
 * - Dev Electron invocation (`electron ./dist/main/index.js ...`, `process.defaultApp === true`):
 *   user flags start at `argv[2]`.
 */
export function extractElectronCliArgs(
  rawArgv: ReadonlyArray<string>,
  isDefaultApp?: boolean,
): string[] {
  const defaultApp =
    isDefaultApp ??
    Boolean((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp);
  return defaultApp ? rawArgv.slice(2) : rawArgv.slice(1);
}

/**
 * Builds clean `app.relaunch({ args })` arguments without duplicating `--app`, `--policy-mode`,
 * `--strict`, or macOS `-psn_*` LaunchServices arguments.
 */
export function buildRelaunchArgs(
  rawArgv: ReadonlyArray<string>,
  nextPolicyMode: SeatPolicyMode,
  opts?: { isAppBundle?: boolean },
): string[] {
  const out: string[] = [];
  const rest = rawArgv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (
      arg === '--app' ||
      arg.startsWith('--app=') ||
      arg === '--strict' ||
      arg === '--open-web' ||
      arg.startsWith('--policy-mode=') ||
      arg.startsWith('-psn_')
    ) {
      continue;
    }
    if (arg === '--policy-mode') {
      i += 1; // skip paired value
      continue;
    }
    // Inside BatonPass.app, Contents/Resources/app/launcher.mjs loads workspace dist automatically
    if (opts?.isAppBundle && !arg.startsWith('-')) {
      continue;
    }
    out.push(arg);
  }
  out.push('--app', `--policy-mode=${nextPolicyMode}`);
  return out;
}

/**
 * Resolves a real system `node` binary path (never Electron's `process.execPath` inside `.app`)
 * for generating zero-secret MCP client configuration JSON.
 */
export function resolveSystemNodeBinary(): string {
  const envNode = process.env.BATONPASS_NODE_BIN?.trim();
  if (envNode && fs.existsSync(envNode)) {
    return envNode;
  }
  // If running under plain Node (not Electron), process.execPath is already node
  if (!process.versions.electron && process.execPath) {
    return process.execPath;
  }
  const candidates = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ];
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    candidates.unshift(path.join(dir, 'node'));
  }
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {}
  }
  return 'node';
}

/**
 * Generates zero-secret MCP client configuration JSON pointing at `@batonpass/core/mcp-stdio-bridge`
 * in default auto-discovery mode (discovers `~/.batonpass/live.json` dynamically).
 */
export function buildMcpClientConfigJson(params: {
  bridgeEntryPath: string;
  nodeBinary?: string;
}): string {
  const command = params.nodeBinary ?? resolveSystemNodeBinary();
  return (
    JSON.stringify(
      {
        mcpServers: {
          batonpass: {
            command,
            args: [params.bridgeEntryPath],
          },
        },
      },
      null,
      2,
    ) + '\n'
  );
}
