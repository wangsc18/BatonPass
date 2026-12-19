import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_USER_STATE_DIR = path.join(os.homedir(), '.batonpass');
export const DEFAULT_USER_LIVE_STATE_PATH = path.join(DEFAULT_USER_STATE_DIR, 'live.json');

const MAX_LIVE_STATE_BYTES = 64 * 1024;
const LAUNCH_HINT =
  'Launch /Applications/BatonPass.app (or run "open -a BatonPass") and retry.';

export interface LiveHostState {
  pid: number;
  electron: string;
  chrome: string;
  mode: string;
  policyMode?: 'open-web' | 'strict';
  sites?: string[];
  upstreamProxy?: Record<string, unknown> | null;
  socketPath: string;
  token: string;
  principalId: string;
  l4Host?: string;
  l4Port: number;
  l4Pid?: number;
  policyVersion: string;
  quoteOrigin?: string | null;
  quoteUrl?: string | null;
  bridgeEntry?: string;
  appBundle?: boolean;
  startedAt: number;
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function formatOctalMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === code);
}

function verifyExistingPrivateDir(dirPath: string): void {
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink state directory: ${dirPath}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`State directory path is not a directory: ${dirPath}`);
  }
  const uid = currentUid();
  if (uid !== null && st.uid !== uid) {
    throw new Error(`State directory "${dirPath}" is not owned by current user (uid ${st.uid} !== ${uid})`);
  }
  if (uid !== null && (st.mode & 0o077) !== 0) {
    throw new Error(
      `Refusing state directory "${dirPath}" with overly broad permissions (${formatOctalMode(st.mode)}); expected 0700`,
    );
  }
}

/**
 * Ensures the private BatonPass user state directory exists (default `~/.batonpass`) with mode `0o700`.
 * Fails closed if an existing path is a symlink, non-directory, owned by another user,
 * or has permissions wider than `0o700`.
 */
export function ensurePrivateUserDir(dirPath: string = DEFAULT_USER_STATE_DIR): string {
  const resolved = path.resolve(dirPath);
  try {
    verifyExistingPrivateDir(resolved);
    return resolved;
  } catch (err) {
    if (!isErrnoCode(err, 'ENOENT')) {
      throw err;
    }
  }

  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  // Ensure mode is exact 0o700 even under unusual umask, after verifying non-symlink
  const created = fs.lstatSync(resolved);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink created at state directory: ${resolved}`);
  }
  if (currentUid() !== null && (created.mode & 0o077) !== 0) {
    fs.chmodSync(resolved, 0o700);
  }
  verifyExistingPrivateDir(resolved);
  return resolved;
}

function validateLiveStateShape(raw: unknown, statePath: string): LiveHostState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid live state JSON object at ${statePath}`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.pid !== 'number' || !Number.isSafeInteger(obj.pid) || obj.pid <= 0) {
    throw new Error(`Invalid "pid" in live state file ${statePath}`);
  }
  if (
    typeof obj.socketPath !== 'string' ||
    obj.socketPath.trim().length === 0 ||
    !path.isAbsolute(obj.socketPath)
  ) {
    throw new Error(`Invalid "socketPath" in live state file ${statePath}`);
  }
  if (typeof obj.token !== 'string' || obj.token.trim().length === 0) {
    throw new Error(`Invalid "token" in live state file ${statePath}`);
  }
  return obj as unknown as LiveHostState;
}

/**
 * Atomically writes the BatonPass host live-state JSON with `0o600` permissions inside a
 * verified `0o700` user-owned directory. Refuses symlinks and uses `O_CREAT | O_EXCL | O_NOFOLLOW`
 * on the staging temp file before atomic `renameSync`.
 */
export function writeVerifiedLiveState(
  state: LiveHostState,
  statePath: string = DEFAULT_USER_LIVE_STATE_PATH,
): void {
  validateLiveStateShape(state, statePath);
  const resolved = path.resolve(statePath);
  const parentDir = path.dirname(resolved);
  ensurePrivateUserDir(parentDir);

  // Refuse overwriting an existing symlink, non-regular file, or foreign-owned file
  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink live state file: ${resolved}`);
    }
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular live state path: ${resolved}`);
    }
    const uid = currentUid();
    if (uid !== null && existing.uid !== uid) {
      throw new Error(`Refusing to overwrite live state file owned by another user: ${resolved}`);
    }
  } catch (err) {
    if (!isErrnoCode(err, 'ENOENT')) {
      throw err;
    }
  }

  const tmpPath = path.join(
    parentDir,
    `.live.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, openFlags, 0o600);
    const content = Buffer.from(JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.writeFileSync(fd, content);
    if (currentUid() !== null) {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    // Re-check target is not a symlink right before atomic rename
    try {
      const preRename = fs.lstatSync(resolved);
      if (preRename.isSymbolicLink()) {
        throw new Error(`Refusing to replace symlink live state file: ${resolved}`);
      }
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT')) {
        throw err;
      }
    }

    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Reads and strictly verifies the BatonPass host live-state JSON (default `~/.batonpass/live.json`):
 * - Parent directory: non-symlink, directory, owned by current user, mode `(mode & 0o077) === 0`.
 * - State file: opened via `O_NOFOLLOW`, regular file, owned by current user, mode `(mode & 0o077) === 0`, `<= 64 KiB`.
 * - JSON schema: positive integer `pid`, non-empty `socketPath` & `token`.
 * - Socket file: exists, non-symlink, `isSocket()`, owned by current user, mode `(mode & 0o077) === 0`.
 * Never includes the bearer token in error messages.
 */
export function readVerifiedLiveState(
  statePath: string = DEFAULT_USER_LIVE_STATE_PATH,
): LiveHostState {
  const resolved = path.resolve(statePath);
  const parentDir = path.dirname(resolved);

  try {
    verifyExistingPrivateDir(parentDir);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      throw new Error(
        `BatonPass is not running (state file not found at ${resolved}). ${LAUNCH_HINT}`,
      );
    }
    throw err;
  }

  let lstatEntry: fs.Stats;
  try {
    lstatEntry = fs.lstatSync(resolved);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      throw new Error(
        `BatonPass is not running (state file not found at ${resolved}). ${LAUNCH_HINT}`,
      );
    }
    throw err;
  }

  if (lstatEntry.isSymbolicLink()) {
    throw new Error(`Refusing symlink live state file: ${resolved}`);
  }
  if (!lstatEntry.isFile()) {
    throw new Error(`Refusing non-regular live state file: ${resolved}`);
  }

  const uid = currentUid();
  let rawText: string;
  let fd: number | null = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular live state file: ${resolved}`);
    }
    if (st.size > MAX_LIVE_STATE_BYTES) {
      throw new Error(`Live state file "${resolved}" exceeds maximum size (${MAX_LIVE_STATE_BYTES} bytes)`);
    }
    if (uid !== null && st.uid !== uid) {
      throw new Error(`Live state file "${resolved}" is not owned by current user`);
    }
    if (uid !== null && (st.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing live state file "${resolved}" with overly broad permissions (${formatOctalMode(st.mode)}); expected 0600`,
      );
    }
    rawText = fs.readFileSync(fd, 'utf8');
  } catch (err) {
    if (isErrnoCode(err, 'ELOOP')) {
      throw new Error(`Refusing symlink live state file: ${resolved}`);
    }
    if (isErrnoCode(err, 'ENOENT')) {
      throw new Error(
        `BatonPass is not running (state file not found at ${resolved}). ${LAUNCH_HINT}`,
      );
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Corrupted JSON in live state file ${resolved}. ${LAUNCH_HINT}`);
  }
  const state = validateLiveStateShape(parsed, resolved);

  // Verify the referenced Unix Domain Socket exists, is a real socket, not a symlink, and owned by us
  let sockStat: fs.Stats;
  try {
    sockStat = fs.lstatSync(state.socketPath);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      throw new Error(
        `BatonPass IPC socket not found at ${state.socketPath} (stale state for pid ${state.pid}). ${LAUNCH_HINT}`,
      );
    }
    throw err;
  }
  if (sockStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink IPC socket: ${state.socketPath}`);
  }
  if (!sockStat.isSocket()) {
    throw new Error(`BatonPass IPC path is not a Unix domain socket: ${state.socketPath}`);
  }
  if (uid !== null && sockStat.uid !== uid) {
    throw new Error(`BatonPass IPC socket "${state.socketPath}" is not owned by current user`);
  }
  if (uid !== null && (sockStat.mode & 0o077) !== 0) {
    throw new Error(
      `Refusing IPC socket "${state.socketPath}" with overly broad permissions (${formatOctalMode(sockStat.mode)}); expected 0600`,
    );
  }

  return state;
}

/**
 * Safely removes the live-state file after non-symlink and ownership checks.
 * When `expectedPid` is provided, only deletes the file if its recorded `pid === expectedPid`
 * (preventing an exiting older host from deleting a newly restarted host's live state).
 */
export function removeVerifiedLiveState(
  expectedPid?: number,
  statePath: string = DEFAULT_USER_LIVE_STATE_PATH,
): boolean {
  const resolved = path.resolve(statePath);
  const parentDir = path.dirname(resolved);

  try {
    verifyExistingPrivateDir(parentDir);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return false;
    throw err;
  }

  let st: fs.Stats;
  try {
    st = fs.lstatSync(resolved);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return false;
    throw err;
  }

  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to remove symlink live state file: ${resolved}`);
  }
  if (!st.isFile()) {
    throw new Error(`Refusing to remove non-regular live state file: ${resolved}`);
  }
  const uid = currentUid();
  if (uid !== null && st.uid !== uid) {
    throw new Error(`Refusing to remove live state file owned by another user: ${resolved}`);
  }

  if (expectedPid !== undefined) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.size > MAX_LIVE_STATE_BYTES) return false;
      const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as { pid?: unknown };
      if (parsed?.pid !== expectedPid) {
        return false;
      }
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return false;
      if (isErrnoCode(err, 'ELOOP')) {
        throw new Error(`Refusing to remove symlink live state file: ${resolved}`);
      }
      return false;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  try {
    fs.unlinkSync(resolved);
    return true;
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return false;
    throw err;
  }
}
