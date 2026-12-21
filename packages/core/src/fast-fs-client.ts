/**
 * Stage 5A Turbo Core — High-speed native filesystem client & pure-Node.js fast fallback.
 *
 * Speaks the exact NUL-delimited binary protocol of `packages/macos-vm/Sources/batonpass-clone/main.c`:
 * - Persistent `--daemon` mode (`<cmd>\0<argc>\0<arg0>\0...\0` -> `OK\t<byteLen>\n<bytes>` | `ERR\t<byteLen>\n<bytes>`)
 *   for 0 ms main-thread-blocking async scans, diffs, manifest diffs, incremental CAS seals, and batch clones.
 * - Synchronous CLI wrappers (`--scan`, `--diff`, `--diff-manifest`) for legacy synchronous callers.
 * - Automatic capability detection: if `batonpass-clone` is absent, non-macOS, or an older 2-arg binary
 *   without Turbo subcommands, seamlessly falls back to a fast pure-Node.js engine (`readdir withFileTypes`,
 *   `lstat bigint`, shared 64 KiB hash buffer, exact racy-window stat-tuple short-circuit).
 */

import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FolderDiffSummary } from '@batonpass/protocol';
import { ensurePrivateUserDir } from './live-state.js';

/**
 * Writes the full slice `[0, length)` of `buf` to `fd`, looping cleanly on POSIX short writes
 * and failing closed if the kernel returns `<= 0` bytes written.
 */
export function writeAllFdSync(
  fd: number,
  buf: Buffer,
  length: number,
  writeSyncImpl: (fd: number, buf: Buffer, offset: number, length: number) => number = fs.writeSync,
): void {
  let offset = 0;
  while (offset < length) {
    const written = writeSyncImpl(fd, buf, offset, length - offset);
    if (typeof written !== 'number' || !Number.isFinite(written) || written <= 0) {
      throw Object.assign(
        new Error(`Short/zero write while writing file (${offset}/${length} bytes written)`),
        { membraneCode: 'INGEST_FAILED' },
      );
    }
    offset += written;
  }
}

const SHARED_HASH_BUF = Buffer.allocUnsafe(64 * 1024);
const MAX_WALK_DEPTH = 128;
const ASYNC_YIELD_EVERY = 64;
const NS_PER_SEC = 1_000_000_000n;
/** 10 ms racy safety margin on nanosecond-capable filesystems (exact parity with C `--cas-seal`). */
const RACY_NS_MARGIN = 10_000_000n;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_MANIFEST_BYTES = 128 * 1024 * 1024; // 128 MiB safety cap

/**
 * Case-insensitive + Unicode NFC check for protected `.git` directory/file segments,
 * preventing macOS APFS case-folding or NFD/NFC collisions from leaking or overwriting Git metadata.
 */
export function isProtectedGitSegment(segment: string): boolean {
  return segment.normalize('NFC').toLowerCase() === '.git';
}

export interface ScanFileEntry {
  kind: 'file';
  relPath: string;
  dev: bigint;
  ino: bigint;
  size: number;
  mode: number;
  mtimeSec: bigint;
  mtimeNsec: bigint;
  ctimeSec: bigint;
  ctimeNsec: bigint;
}

export interface ScanSymlinkEntry {
  kind: 'symlink';
  relPath: string;
  mode: number;
  linkTarget: string;
}

export type ScanEntry = ScanFileEntry | ScanSymlinkEntry;

export interface ScanTreeResult {
  entries: Map<string, ScanEntry>;
  fileCount: number;
  totalBytes: number;
  nowSec: bigint;
  nowNsec: bigint;
}

export interface ManifestFileEntry extends ScanFileEntry {
  sha256: string;
}

export type ManifestEntry = ManifestFileEntry | ScanSymlinkEntry;

export interface ManifestV1 {
  snapStartSec: bigint;
  snapStartNsec: bigint;
  entries: Map<string, ManifestEntry>;
}

export interface CasSealResult {
  fileCount: number;
  totalBytes: number;
  reusedCount: number;
  clonedCount: number;
  method: 'apfs_clonefile' | 'copy_fallback';
  snapStartSec: bigint;
  snapStartNsec: bigint;
}

export type HashBatchItemResult =
  | { ok: true; sha256: string; size: number }
  | { ok: false; errno: number };

export type CloneBatchItemResult = 'OK' | 'EXISTS' | { error: number };

export interface PathDiffPatch {
  added: string[];
  modified: string[];
  deleted: string[];
  unchanged: string[];
  requiresFullScan: boolean;
}

export interface FastFsClientOptions {
  binaryPath?: string;
  timeoutMs?: number;
}

// ---- Timestamp & Racy-Window Helpers ----

export function currentRealtimeNs(): { sec: bigint; nsec: bigint } {
  // Date.now() gives wall-clock ms aligned with filesystem mtime/ctime (CLOCK_REALTIME)
  const ms = BigInt(Date.now());
  return {
    sec: ms / 1000n,
    nsec: (ms % 1000n) * 1_000_000n,
  };
}

function splitNs(totalNs: bigint): { sec: bigint; nsec: bigint } {
  const sec = totalNs / NS_PER_SEC;
  let nsec = totalNs % NS_PER_SEC;
  if (nsec < 0n) {
    nsec += NS_PER_SEC;
    return { sec: sec - 1n, nsec };
  }
  return { sec, nsec };
}

/**
 * Determines whether a stat entry is strictly outside the racy-clean window of `prevSnapStart`.
 * Exact parity with native `batonpass-clone` C implementation:
 * - Nanosecond-capable FS (`mtimeNsec != 0 || ctimeNsec != 0`): `ctime < prevSnapStart - 10ms`.
 * - Coarse 1-second FS (`mtimeNsec == 0 && ctimeNsec == 0`): `ctimeSec < prevSnapStartSec - 1`.
 */
export function isEntryNonRacy(
  entry: Pick<ScanFileEntry, 'mtimeNsec' | 'ctimeSec' | 'ctimeNsec'>,
  prevSnapStartSec: bigint,
  prevSnapStartNsec: bigint,
): boolean {
  if (entry.mtimeNsec !== 0n || entry.ctimeNsec !== 0n) {
    const entryCtimeNs = entry.ctimeSec * NS_PER_SEC + entry.ctimeNsec;
    const prevStartNs = prevSnapStartSec * NS_PER_SEC + prevSnapStartNsec;
    return entryCtimeNs < prevStartNs - RACY_NS_MARGIN;
  }
  return entry.ctimeSec < prevSnapStartSec - 1n;
}

export function statTuplesEqual(
  a: Pick<ScanFileEntry, 'dev' | 'ino' | 'size' | 'mtimeSec' | 'mtimeNsec' | 'ctimeSec' | 'ctimeNsec'>,
  b: Pick<ScanFileEntry, 'dev' | 'ino' | 'size' | 'mtimeSec' | 'mtimeNsec' | 'ctimeSec' | 'ctimeNsec'>,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeSec === b.mtimeSec &&
    a.mtimeNsec === b.mtimeNsec &&
    a.ctimeSec === b.ctimeSec &&
    a.ctimeNsec === b.ctimeNsec
  );
}

// ---- Binary-Safe NUL-Delimited Parsers & Serializers ----

function splitNulTokens(buf: Buffer): string[] {
  const tokens: string[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      tokens.push(buf.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  if (start < buf.length) {
    tokens.push(buf.subarray(start).toString('utf8'));
  }
  return tokens;
}

function parseBigIntStrict(raw: string, label: string): bigint {
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`Malformed integer field (${label}): "${raw}"`);
  }
  return BigInt(raw);
}

function parseNonNegIntStrict(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Malformed non-negative integer field (${label}): "${raw}"`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`Out-of-range integer field (${label}): "${raw}"`);
  }
  return n;
}

function parseOctalModeStrict(raw: string): number {
  if (!/^[0-7]{1,6}$/.test(raw)) {
    throw new Error(`Malformed octal mode field: "${raw}"`);
  }
  return parseInt(raw, 8) & 0o777;
}

/**
 * Parses stdout of `batonpass-clone --scan <rootDir>`.
 */
export function parseScanOutput(buf: Buffer): ScanTreeResult {
  const tokens = splitNulTokens(buf);
  const entries = new Map<string, ScanEntry>();
  let fileCount = 0;
  let totalBytes = 0;
  let nowSec = 0n;
  let nowNsec = 0n;
  let sawSummary = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i]!;
    if (rec.length === 0) continue;
    if (rec.startsWith('F\t')) {
      const parts = rec.split('\t');
      if (parts.length < 10) {
        throw new Error(`Malformed --scan F record (${parts.length} fields)`);
      }
      const relPath = parts.slice(9).join('\t');
      entries.set(relPath, {
        kind: 'file',
        relPath,
        dev: parseBigIntStrict(parts[1]!, 'dev'),
        ino: parseBigIntStrict(parts[2]!, 'ino'),
        size: parseNonNegIntStrict(parts[3]!, 'size'),
        mode: parseOctalModeStrict(parts[4]!),
        mtimeSec: parseBigIntStrict(parts[5]!, 'mtimeSec'),
        mtimeNsec: parseBigIntStrict(parts[6]!, 'mtimeNsec'),
        ctimeSec: parseBigIntStrict(parts[7]!, 'ctimeSec'),
        ctimeNsec: parseBigIntStrict(parts[8]!, 'ctimeNsec'),
      });
    } else if (rec.startsWith('L\t')) {
      const parts = rec.split('\t');
      if (parts.length < 3 || i + 1 >= tokens.length) {
        throw new Error('Malformed --scan L record');
      }
      const mode = parseOctalModeStrict(parts[1]!);
      const relPath = parts.slice(2).join('\t');
      const linkTarget = tokens[i + 1]!;
      i += 1;
      entries.set(relPath, {
        kind: 'symlink',
        relPath,
        mode,
        linkTarget,
      });
    } else if (rec.startsWith('S\t')) {
      const parts = rec.split('\t');
      if (parts.length !== 5) {
        throw new Error(`Malformed --scan S summary record (${parts.length} fields)`);
      }
      fileCount = parseNonNegIntStrict(parts[1]!, 'fileCount');
      totalBytes = parseNonNegIntStrict(parts[2]!, 'totalBytes');
      nowSec = parseBigIntStrict(parts[3]!, 'nowSec');
      nowNsec = parseBigIntStrict(parts[4]!, 'nowNsec');
      sawSummary = true;
    } else {
      throw new Error(`Unexpected --scan record prefix: "${rec.slice(0, 16)}"`);
    }
  }

  if (!sawSummary) {
    throw new Error('Truncated --scan output: missing S summary record');
  }
  return { entries, fileCount, totalBytes, nowSec, nowNsec };
}

/**
 * Parses stdout of `batonpass-clone --diff` or `--diff-manifest`.
 */
export function parseDiffOutput(buf: Buffer): FolderDiffSummary {
  const tokens = splitNulTokens(buf);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  let sawEnd = false;

  for (const rec of tokens) {
    if (rec.length === 0) continue;
    if (rec === 'END') {
      sawEnd = true;
      break;
    }
    if (rec.startsWith('A\t')) {
      added.push(rec.slice(2));
    } else if (rec.startsWith('M\t')) {
      modified.push(rec.slice(2));
    } else if (rec.startsWith('D\t')) {
      deleted.push(rec.slice(2));
    } else {
      throw new Error(`Unexpected --diff record: "${rec.slice(0, 16)}"`);
    }
  }
  if (!sawEnd) {
    throw new Error('Truncated --diff output: missing END sentinel');
  }
  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted, skippedGit: true };
}

/**
 * Parses stdout / daemon payload of `batonpass-clone --diff-paths` / `DIFF_PATHS`.
 * Records: `A\t<rel>\0`, `M\t<rel>\0`, `D\t<rel>\0`, `U\t<rel>\0`, `FULL\0`, terminated by `END\0`.
 */
export function parseDiffPathsOutput(buf: Buffer): PathDiffPatch {
  const tokens = splitNulTokens(buf);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  const unchanged: string[] = [];
  let requiresFullScan = false;
  let sawEnd = false;

  for (const rec of tokens) {
    if (rec.length === 0) continue;
    if (rec === 'END') {
      sawEnd = true;
      break;
    }
    if (rec === 'FULL') {
      requiresFullScan = true;
      continue;
    }
    if (rec.startsWith('A\t')) {
      added.push(rec.slice(2));
    } else if (rec.startsWith('M\t')) {
      modified.push(rec.slice(2));
    } else if (rec.startsWith('D\t')) {
      deleted.push(rec.slice(2));
    } else if (rec.startsWith('U\t')) {
      unchanged.push(rec.slice(2));
    } else {
      throw new Error(`Unexpected --diff-paths record: "${rec.slice(0, 16)}"`);
    }
  }
  if (!sawEnd) {
    throw new Error('Truncated --diff-paths output: missing END sentinel');
  }
  return { added, modified, deleted, unchanged, requiresFullScan };
}

/**
 * Parses stdout of `batonpass-clone --cas-seal`.
 */
export function parseCasSealOutput(buf: Buffer): CasSealResult {
  const tokens = splitNulTokens(buf);
  for (const rec of tokens) {
    if (rec.startsWith('S\t')) {
      const parts = rec.split('\t');
      if (parts.length !== 8) {
        throw new Error(`Malformed --cas-seal S record (${parts.length} fields)`);
      }
      const methodRaw = parts[5]!;
      const method: 'apfs_clonefile' | 'copy_fallback' =
        methodRaw === 'apfs_clonefile' ? 'apfs_clonefile' : 'copy_fallback';
      return {
        fileCount: parseNonNegIntStrict(parts[1]!, 'fileCount'),
        totalBytes: parseNonNegIntStrict(parts[2]!, 'totalBytes'),
        reusedCount: parseNonNegIntStrict(parts[3]!, 'reusedCount'),
        clonedCount: parseNonNegIntStrict(parts[4]!, 'clonedCount'),
        method,
        snapStartSec: parseBigIntStrict(parts[6]!, 'snapStartSec'),
        snapStartNsec: parseBigIntStrict(parts[7]!, 'snapStartNsec'),
      };
    }
  }
  throw new Error('Truncated --cas-seal output: missing S summary record');
}

/**
 * Parses stdout of `batonpass-clone --hash-batch`.
 */
export function parseHashBatchOutput(buf: Buffer): HashBatchItemResult[] {
  const tokens = splitNulTokens(buf);
  const results: HashBatchItemResult[] = [];
  for (const rec of tokens) {
    if (rec.length === 0) continue;
    if (rec.startsWith('H\t')) {
      const parts = rec.split('\t');
      if (parts.length !== 3 || !SHA256_HEX_RE.test(parts[1]!)) {
        throw new Error(`Malformed --hash-batch H record`);
      }
      results.push({
        ok: true,
        sha256: parts[1]!,
        size: parseNonNegIntStrict(parts[2]!, 'size'),
      });
    } else if (rec.startsWith('E\t')) {
      const parts = rec.split('\t');
      results.push({
        ok: false,
        errno: parts.length >= 2 ? parseNonNegIntStrict(parts[1]!, 'errno') : 1,
      });
    } else {
      throw new Error(`Unexpected --hash-batch record: "${rec.slice(0, 16)}"`);
    }
  }
  return results;
}

/**
 * Parses stdout of `batonpass-clone --clone-batch`.
 */
export function parseCloneBatchOutput(buf: Buffer): CloneBatchItemResult[] {
  const tokens = splitNulTokens(buf);
  const results: CloneBatchItemResult[] = [];
  for (const rec of tokens) {
    if (rec.length === 0) continue;
    if (rec === 'OK') {
      results.push('OK');
    } else if (rec === 'EXISTS') {
      results.push('EXISTS');
    } else if (rec.startsWith('ERR\t')) {
      const parts = rec.split('\t');
      results.push({
        error: parts.length >= 2 ? parseNonNegIntStrict(parts[1]!, 'errno') : 1,
      });
    } else {
      throw new Error(`Unexpected --clone-batch record: "${rec.slice(0, 16)}"`);
    }
  }
  return results;
}

/**
 * Parses a V1 NUL-delimited manifest file (`manifest.nul` or `stat-index.nul`).
 */
export function parseManifestV1(buf: Buffer): ManifestV1 {
  const tokens = splitNulTokens(buf);
  if (tokens.length === 0 || !tokens[0]!.startsWith('V1\t')) {
    throw new Error('Invalid manifest header (expected V1)');
  }
  const hdrParts = tokens[0]!.split('\t');
  if (hdrParts.length !== 3) {
    throw new Error(`Malformed V1 manifest header (${hdrParts.length} fields)`);
  }
  const snapStartSec = parseBigIntStrict(hdrParts[1]!, 'snapStartSec');
  const snapStartNsec = parseBigIntStrict(hdrParts[2]!, 'snapStartNsec');
  const entries = new Map<string, ManifestEntry>();

  for (let i = 1; i < tokens.length; i += 1) {
    const rec = tokens[i]!;
    if (rec.length === 0) continue;
    if (rec.startsWith('F\t')) {
      const parts = rec.split('\t');
      if (parts.length < 11) {
        throw new Error(`Malformed manifest F record (${parts.length} fields)`);
      }
      const sha256 = parts[9]!;
      if (!SHA256_HEX_RE.test(sha256)) {
        throw new Error(`Invalid sha256 in manifest F record: "${sha256}"`);
      }
      const relPath = parts.slice(10).join('\t');
      entries.set(relPath, {
        kind: 'file',
        relPath,
        dev: parseBigIntStrict(parts[1]!, 'dev'),
        ino: parseBigIntStrict(parts[2]!, 'ino'),
        size: parseNonNegIntStrict(parts[3]!, 'size'),
        mode: parseOctalModeStrict(parts[4]!),
        mtimeSec: parseBigIntStrict(parts[5]!, 'mtimeSec'),
        mtimeNsec: parseBigIntStrict(parts[6]!, 'mtimeNsec'),
        ctimeSec: parseBigIntStrict(parts[7]!, 'ctimeSec'),
        ctimeNsec: parseBigIntStrict(parts[8]!, 'ctimeNsec'),
        sha256,
      });
    } else if (rec.startsWith('L\t')) {
      const parts = rec.split('\t');
      if (parts.length < 3 || i + 1 >= tokens.length) {
        throw new Error('Malformed manifest L record');
      }
      const mode = parseOctalModeStrict(parts[1]!);
      const relPath = parts.slice(2).join('\t');
      const linkTarget = tokens[i + 1]!;
      i += 1;
      entries.set(relPath, {
        kind: 'symlink',
        relPath,
        mode,
        linkTarget,
      });
    } else {
      throw new Error(`Unexpected manifest record: "${rec.slice(0, 16)}"`);
    }
  }

  return { snapStartSec, snapStartNsec, entries };
}

/**
 * Serializes a `ManifestV1` to the exact NUL-delimited V1 binary format understood by
 * `batonpass-clone --cas-seal` and `--diff-manifest`.
 */
export function serializeManifestV1(manifest: ManifestV1): Buffer {
  const chunks: Buffer[] = [
    Buffer.from(`V1\t${manifest.snapStartSec.toString()}\t${manifest.snapStartNsec.toString()}\0`, 'utf8'),
  ];
  const sortedKeys = [...manifest.entries.keys()].sort((a, b) =>
    Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
  );
  for (const relPath of sortedKeys) {
    const entry = manifest.entries.get(relPath)!;
    if (entry.kind === 'file') {
      const modeOctal = (entry.mode & 0o777).toString(8).padStart(4, '0');
      chunks.push(
        Buffer.from(
          `F\t${entry.dev.toString()}\t${entry.ino.toString()}\t${entry.size}\t${modeOctal}\t${entry.mtimeSec.toString()}\t${entry.mtimeNsec.toString()}\t${entry.ctimeSec.toString()}\t${entry.ctimeNsec.toString()}\t${entry.sha256}\t${entry.relPath}\0`,
          'utf8',
        ),
      );
    } else {
      const modeOctal = (entry.mode & 0o777).toString(8).padStart(4, '0');
      chunks.push(Buffer.from(`L\t${modeOctal}\t${entry.relPath}\0${entry.linkTarget}\0`, 'utf8'));
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Safely reads and parses a V1 manifest file (`O_NOFOLLOW`, regular file check, size cap).
 */
export function readManifestV1File(manifestPath: string): ManifestV1 | null {
  let fd: number | null = null;
  try {
    const lst = fs.lstatSync(manifestPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    fd = fs.openSync(manifestPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) return null;
    const raw = fs.readFileSync(fd);
    return parseManifestV1(raw);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Atomically persists a V1 manifest file (`0o600` exclusive temp + `fsync` + `rename`).
 */
export function writeManifestV1Atomic(manifestPath: string, manifest: ManifestV1): void {
  const resolved = path.resolve(manifestPath);
  const parent = path.dirname(resolved);
  const tmpPath = path.join(
    parent,
    `.manifest.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const payload = serializeManifestV1(manifest);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmpPath, flags, 0o600);
  try {
    writeAllFdSync(fd, payload, payload.length);
    if (typeof process.getuid === 'function') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, resolved);
}

/**
 * Atomically persists a V1 manifest file asynchronously (`0o600` exclusive temp + `fh.sync()` + `rename`).
 */
export async function writeManifestV1AtomicAsync(
  manifestPath: string,
  manifest: ManifestV1,
): Promise<void> {
  const resolved = path.resolve(manifestPath);
  const parent = path.dirname(resolved);
  const tmpPath = path.join(
    parent,
    `.manifest.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const payload = serializeManifestV1(manifest);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(tmpPath, flags, 0o600);
    await fh.writeFile(payload);
    if (typeof process.getuid === 'function') {
      await fh.chmod(0o600);
    }
    await fh.sync();
    await fh.close();
    fh = null;
    await fs.promises.rename(tmpPath, resolved);
  } catch (err) {
    if (fh) {
      try {
        await fh.close();
      } catch {}
    }
    try {
      await fs.promises.unlink(tmpPath);
    } catch {}
    throw err;
  }
}

function isLowerHex64(buf: Buffer, start: number): boolean {
  for (let i = start; i < start + 64; i += 1) {
    const b = buf[i]!;
    if (!((b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66))) {
      return false;
    }
  }
  return true;
}

async function readRegularFileNoFollowAsync(
  filePath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    return await fh.readFile();
  } catch {
    return null;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {}
    }
  }
}

export type ExtractManifestSha256Result =
  | { status: 'ok' }
  | { status: 'missing' }
  | { status: 'error'; error: string };

/**
 * Strict, fail-closed, non-blocking, zero-BigInt extractor for background CAS GC (Stage 5B P0-2):
 * distinguishes clean `ENOENT` (`status: 'missing'`) from real I/O, permission, symlink (`ELOOP`),
 * size-cap, or manifest corruption errors (`status: 'error'`) so GC NEVER deletes protected blobs
 * when a surviving manifest fails to open or parse.
 */
export async function extractManifestSha256SetStrictAsync(
  manifestPath: string,
  target: Set<string>,
): Promise<ExtractManifestSha256Result> {
  let fh: fs.promises.FileHandle | null = null;
  let buf: Buffer;
  try {
    fh = await fs.promises.open(
      manifestPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) {
      return {
        status: 'error',
        error: `Manifest is not a regular file or exceeds ${MAX_MANIFEST_BYTES} bytes: ${manifestPath}`,
      };
    }
    buf = await fh.readFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return {
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {}
    }
  }

  if (buf.length < 4 || buf[0] !== 0x56 || buf[1] !== 0x31 || buf[2] !== 0x09) {
    return { status: 'error', error: `Invalid V1 manifest header: ${manifestPath}` };
  }
  const hdrEnd = buf.indexOf(0, 3);
  if (hdrEnd === -1) {
    return { status: 'error', error: `Truncated V1 manifest header: ${manifestPath}` };
  }

  let offset = hdrEnd + 1;
  let records = 0;

  while (offset < buf.length) {
    const nulIdx = buf.indexOf(0, offset);
    const end = nulIdx === -1 ? buf.length : nulIdx;

    if (end > offset) {
      if (end - offset < 2) {
        return { status: 'error', error: `Malformed manifest record at offset ${offset}` };
      }
      const tag = buf[offset]!;
      const sep = buf[offset + 1]!;
      if (tag === 0x4c && sep === 0x09) {
        // `L\t<mode>\t<relPath>\0<linkTarget>\0`: skip both NUL tokens so linkTarget can never alias `F\t`
        if (nulIdx === -1) {
          return { status: 'error', error: `Truncated symlink L record at offset ${offset}` };
        }
        const targetNul = buf.indexOf(0, nulIdx + 1);
        offset = targetNul === -1 ? buf.length : targetNul + 1;
      } else if (tag === 0x46 && sep === 0x09) {
        // `F\tdev\tino\tsize\tmode\tmsec\tmnsec\tcsec\tcnsec\t<sha256>\t<relPath>`
        // Tab #1 is at offset+1; find 8 more tabs to reach tab #9 immediately preceding sha256
        let tabPos = offset + 1;
        for (let t = 0; t < 8; t += 1) {
          tabPos = buf.indexOf(0x09, tabPos + 1);
          if (tabPos === -1 || tabPos >= end) {
            return { status: 'error', error: `Malformed F record tab structure at offset ${offset}` };
          }
        }
        const shaStart = tabPos + 1;
        const shaEnd = shaStart + 64;
        if (shaEnd >= end || buf[shaEnd] !== 0x09 || !isLowerHex64(buf, shaStart)) {
          return { status: 'error', error: `Invalid sha256 field in F record at offset ${offset}` };
        }
        target.add(buf.toString('ascii', shaStart, shaEnd));
        offset = nulIdx === -1 ? buf.length : nulIdx + 1;
      } else {
        return { status: 'error', error: `Unexpected manifest record tag at offset ${offset}` };
      }
    } else {
      offset = nulIdx === -1 ? buf.length : nulIdx + 1;
    }

    records += 1;
    if (records % 500 === 0) {
      await yieldEventLoop();
    }
  }

  return { status: 'ok' };
}

/**
 * Non-blocking, zero-BigInt, zero-Map extractor for background CAS GC:
 * reads `manifestPath` asynchronously via libuv (`O_NOFOLLOW`) and scans NUL-delimited `F\t`
 * records directly over the Buffer to collect the 10th-column 64-hex `sha256` into `target`,
 * yielding to the event loop every 500 records so main-thread stall stays `< 2 ms`.
 */
export async function extractManifestSha256SetAsync(
  manifestPath: string,
  target: Set<string>,
): Promise<boolean> {
  const res = await extractManifestSha256SetStrictAsync(manifestPath, target);
  return res.status === 'ok';
}

/**
 * Non-blocking chunked parser for V1 NUL-delimited manifest buffers, yielding every 1,000 records
 * so pure-Node fallback paths never stall the main thread on 20,000+ entry manifests.
 */
export async function parseManifestV1Async(buf: Buffer): Promise<ManifestV1> {
  const hdrEnd = buf.indexOf(0);
  if (hdrEnd === -1) {
    throw new Error('Invalid manifest header (expected V1)');
  }
  const hdr = buf.subarray(0, hdrEnd).toString('utf8');
  if (!hdr.startsWith('V1\t')) {
    throw new Error('Invalid manifest header (expected V1)');
  }
  const hdrParts = hdr.split('\t');
  if (hdrParts.length !== 3) {
    throw new Error(`Malformed V1 manifest header (${hdrParts.length} fields)`);
  }
  const snapStartSec = parseBigIntStrict(hdrParts[1]!, 'snapStartSec');
  const snapStartNsec = parseBigIntStrict(hdrParts[2]!, 'snapStartNsec');
  const entries = new Map<string, ManifestEntry>();

  let offset = hdrEnd + 1;
  let records = 0;

  while (offset < buf.length) {
    const nulIdx = buf.indexOf(0, offset);
    const end = nulIdx === -1 ? buf.length : nulIdx;
    if (end > offset) {
      const rec = buf.subarray(offset, end).toString('utf8');
      if (rec.startsWith('F\t')) {
        const parts = rec.split('\t');
        if (parts.length < 11) {
          throw new Error(`Malformed manifest F record (${parts.length} fields)`);
        }
        const sha256 = parts[9]!;
        if (!SHA256_HEX_RE.test(sha256)) {
          throw new Error(`Invalid sha256 in manifest F record: "${sha256}"`);
        }
        const relPath = parts.slice(10).join('\t');
        entries.set(relPath, {
          kind: 'file',
          relPath,
          dev: parseBigIntStrict(parts[1]!, 'dev'),
          ino: parseBigIntStrict(parts[2]!, 'ino'),
          size: parseNonNegIntStrict(parts[3]!, 'size'),
          mode: parseOctalModeStrict(parts[4]!),
          mtimeSec: parseBigIntStrict(parts[5]!, 'mtimeSec'),
          mtimeNsec: parseBigIntStrict(parts[6]!, 'mtimeNsec'),
          ctimeSec: parseBigIntStrict(parts[7]!, 'ctimeSec'),
          ctimeNsec: parseBigIntStrict(parts[8]!, 'ctimeNsec'),
          sha256,
        });
        offset = nulIdx === -1 ? buf.length : nulIdx + 1;
      } else if (rec.startsWith('L\t')) {
        const parts = rec.split('\t');
        if (parts.length < 3 || nulIdx === -1 || nulIdx + 1 > buf.length) {
          throw new Error('Malformed manifest L record');
        }
        const mode = parseOctalModeStrict(parts[1]!);
        const relPath = parts.slice(2).join('\t');
        const targetNul = buf.indexOf(0, nulIdx + 1);
        const targetEnd = targetNul === -1 ? buf.length : targetNul;
        const linkTarget = buf.subarray(nulIdx + 1, targetEnd).toString('utf8');
        entries.set(relPath, {
          kind: 'symlink',
          relPath,
          mode,
          linkTarget,
        });
        offset = targetNul === -1 ? buf.length : targetNul + 1;
      } else {
        throw new Error(`Unexpected manifest record: "${rec.slice(0, 16)}"`);
      }
      records += 1;
      if (records % 500 === 0) {
        await yieldEventLoop();
      }
    } else {
      offset = nulIdx === -1 ? buf.length : nulIdx + 1;
    }
  }

  return { snapStartSec, snapStartNsec, entries };
}

/**
 * Safely and asynchronously reads and parses a V1 manifest file without blocking the event loop.
 */
export async function readManifestV1FileAsync(manifestPath: string): Promise<ManifestV1 | null> {
  const buf = await readRegularFileNoFollowAsync(manifestPath, MAX_MANIFEST_BYTES);
  if (!buf) return null;
  try {
    return await parseManifestV1Async(buf);
  } catch {
    return null;
  }
}

interface ManifestPathLookupResult {
  snapStartSec: bigint;
  snapStartNsec: bigint;
  matched: Map<string, ManifestEntry>;
  directoryHits: Set<string>;
}

/**
 * Non-blocking targeted manifest lookup for the pure-Node fallback of `DIFF_PATHS`:
 * reads the manifest asynchronously and scans NUL records directly over the Buffer (yielding
 * every 2,000 records), allocating BigInts/entries ONLY for requested paths while accurately
 * flagging any target path that matches a directory prefix in the manifest.
 */
async function lookupManifestPathsAsync(
  manifestPath: string,
  targetRelPaths: ReadonlySet<string>,
): Promise<ManifestPathLookupResult | null> {
  const buf = await readRegularFileNoFollowAsync(manifestPath, MAX_MANIFEST_BYTES);
  if (!buf || buf.length < 4) return null;
  const hdrEnd = buf.indexOf(0);
  if (hdrEnd === -1) return null;
  const hdrParts = buf.subarray(0, hdrEnd).toString('utf8').split('\t');
  if (hdrParts.length !== 3 || hdrParts[0] !== 'V1') return null;

  let snapStartSec: bigint;
  let snapStartNsec: bigint;
  try {
    snapStartSec = parseBigIntStrict(hdrParts[1]!, 'snapStartSec');
    snapStartNsec = parseBigIntStrict(hdrParts[2]!, 'snapStartNsec');
  } catch {
    return null;
  }

  const firstSegSet = new Set<string>();
  const dirPrefixes: Array<{ rel: string; prefix: string }> = [];
  for (const rel of targetRelPaths) {
    const slashIdx = rel.indexOf('/');
    firstSegSet.add(slashIdx === -1 ? rel : rel.slice(0, slashIdx));
    dirPrefixes.push({ rel, prefix: `${rel}/` });
  }

  const matched = new Map<string, ManifestEntry>();
  const directoryHits = new Set<string>();
  const checkDirHit = (relPath: string) => {
    const slashIdx = relPath.indexOf('/');
    if (slashIdx === -1) return;
    if (!firstSegSet.has(relPath.slice(0, slashIdx))) return;
    for (const item of dirPrefixes) {
      if (!directoryHits.has(item.rel) && relPath.startsWith(item.prefix)) {
        directoryHits.add(item.rel);
      }
    }
  };

  let offset = hdrEnd + 1;
  let records = 0;

  while (offset < buf.length) {
    const nulIdx = buf.indexOf(0, offset);
    const end = nulIdx === -1 ? buf.length : nulIdx;

    if (end - offset >= 2) {
      const tag = buf[offset]!;
      const sep = buf[offset + 1]!;
      if (tag === 0x46 && sep === 0x09) {
        let tabPos = offset + 1;
        let ok = true;
        for (let t = 0; t < 8; t += 1) {
          tabPos = buf.indexOf(0x09, tabPos + 1);
          if (tabPos === -1 || tabPos >= end) {
            ok = false;
            break;
          }
        }
        if (ok) {
          const shaStart = tabPos + 1;
          const shaEnd = shaStart + 64;
          if (shaEnd < end && buf[shaEnd] === 0x09 && isLowerHex64(buf, shaStart)) {
            const relPath = buf.toString('utf8', shaEnd + 1, end);
            checkDirHit(relPath);
            if (targetRelPaths.has(relPath)) {
              const parts = buf.toString('ascii', offset, shaEnd).split('\t');
              if (parts.length === 10) {
                matched.set(relPath, {
                  kind: 'file',
                  relPath,
                  dev: parseBigIntStrict(parts[1]!, 'dev'),
                  ino: parseBigIntStrict(parts[2]!, 'ino'),
                  size: parseNonNegIntStrict(parts[3]!, 'size'),
                  mode: parseOctalModeStrict(parts[4]!),
                  mtimeSec: parseBigIntStrict(parts[5]!, 'mtimeSec'),
                  mtimeNsec: parseBigIntStrict(parts[6]!, 'mtimeNsec'),
                  ctimeSec: parseBigIntStrict(parts[7]!, 'ctimeSec'),
                  ctimeNsec: parseBigIntStrict(parts[8]!, 'ctimeNsec'),
                  sha256: parts[9]!,
                });
              }
            }
          }
        }
        offset = nulIdx === -1 ? buf.length : nulIdx + 1;
      } else if (tag === 0x4c && sep === 0x09) {
        if (nulIdx === -1) break;
        const tab2 = buf.indexOf(0x09, offset + 2);
        const targetNul = buf.indexOf(0, nulIdx + 1);
        const targetEnd = targetNul === -1 ? buf.length : targetNul;
        if (tab2 !== -1 && tab2 < end) {
          const relPath = buf.toString('utf8', tab2 + 1, end);
          checkDirHit(relPath);
          if (targetRelPaths.has(relPath)) {
            const mode = parseOctalModeStrict(buf.toString('ascii', offset + 2, tab2));
            const linkTarget = buf.toString('utf8', nulIdx + 1, targetEnd);
            matched.set(relPath, {
              kind: 'symlink',
              relPath,
              mode,
              linkTarget,
            });
          }
        }
        offset = targetNul === -1 ? buf.length : targetNul + 1;
      } else {
        offset = nulIdx === -1 ? buf.length : nulIdx + 1;
      }
    } else {
      offset = nulIdx === -1 ? buf.length : nulIdx + 1;
    }

    records += 1;
    if (records % 500 === 0) {
      await yieldEventLoop();
    }
  }

  return { snapStartSec, snapStartNsec, matched, directoryHits };
}

// ---- Pure-Node.js Fast Fallback Operations ----

export function hashRegularFileFastSync(filePath: string): { sha256: string; size: number } {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw Object.assign(new Error(`Not a regular file: ${filePath}`), { code: 'EINVAL' });
    }
    let bytesRead = 0;
    let total = 0;
    while ((bytesRead = fs.readSync(fd, SHARED_HASH_BUF, 0, SHARED_HASH_BUF.length, null)) > 0) {
      hash.update(SHARED_HASH_BUF.subarray(0, bytesRead));
      total += bytesRead;
    }
    return { sha256: hash.digest('hex'), size: total };
  } finally {
    fs.closeSync(fd);
  }
}

export async function hashRegularFileFastAsync(
  filePath: string,
): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash('sha256');
  const fh = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw Object.assign(new Error(`Not a regular file: ${filePath}`), { code: 'EINVAL' });
    }
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    return { sha256: hash.digest('hex'), size: total };
  } finally {
    await fh.close();
  }
}

function statToScanFileEntry(relPath: string, st: fs.BigIntStats): ScanFileEntry {
  const mtime = splitNs(st.mtimeNs);
  const ctime = splitNs(st.ctimeNs);
  return {
    kind: 'file',
    relPath,
    dev: st.dev,
    ino: st.ino,
    size: Number(st.size),
    mode: Number(st.mode & 0o777n),
    mtimeSec: mtime.sec,
    mtimeNsec: mtime.nsec,
    ctimeSec: ctime.sec,
    ctimeNsec: ctime.nsec,
  };
}

export function scanTreeNodeSync(rootDir: string): ScanTreeResult {
  const rootSt = fs.lstatSync(rootDir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error(`Scan root must be a non-symlink directory: ${rootDir}`);
  }
  const now = currentRealtimeNs();
  const entries = new Map<string, ScanEntry>();
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_WALK_DEPTH) {
      throw new Error(`Directory nesting exceeded max depth (${MAX_WALK_DEPTH}): ${absDir}`);
    }
    const dirents = fs.readdirSync(absDir, { withFileTypes: true });
    for (const d of dirents) {
      const name = d.name;
      if (isProtectedGitSegment(name)) continue;
      const absPath = path.join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;

      if (d.isSymbolicLink()) {
        const st = fs.lstatSync(absPath, { bigint: true });
        entries.set(relPath, {
          kind: 'symlink',
          relPath,
          mode: Number(st.mode & 0o777n),
          linkTarget: fs.readlinkSync(absPath),
        });
        fileCount += 1;
      } else if (d.isFile()) {
        const st = fs.lstatSync(absPath, { bigint: true });
        if (st.isSymbolicLink()) {
          entries.set(relPath, {
            kind: 'symlink',
            relPath,
            mode: Number(st.mode & 0o777n),
            linkTarget: fs.readlinkSync(absPath),
          });
          fileCount += 1;
        } else if (st.isFile()) {
          const entry = statToScanFileEntry(relPath, st);
          entries.set(relPath, entry);
          fileCount += 1;
          totalBytes += entry.size;
        }
      } else if (d.isDirectory()) {
        const st = fs.lstatSync(absPath);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          walk(absPath, relPath, depth + 1);
        }
      }
    }
  };

  walk(rootDir, '', 0);
  return { entries, fileCount, totalBytes, nowSec: now.sec, nowNsec: now.nsec };
}

export function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function scanTreeNodeAsync(rootDir: string): Promise<ScanTreeResult> {
  const rootSt = await fs.promises.lstat(rootDir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error(`Scan root must be a non-symlink directory: ${rootDir}`);
  }
  const now = currentRealtimeNs();
  const entries = new Map<string, ScanEntry>();
  let fileCount = 0;
  let totalBytes = 0;
  let opsSinceYield = 0;

  const walk = async (absDir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) {
      throw new Error(`Directory nesting exceeded max depth (${MAX_WALK_DEPTH}): ${absDir}`);
    }
    const dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    for (const d of dirents) {
      const name = d.name;
      if (isProtectedGitSegment(name)) continue;
      const absPath = path.join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;

      opsSinceYield += 1;
      if (opsSinceYield >= ASYNC_YIELD_EVERY) {
        opsSinceYield = 0;
        await yieldEventLoop();
      }

      if (d.isSymbolicLink()) {
        const st = await fs.promises.lstat(absPath, { bigint: true });
        entries.set(relPath, {
          kind: 'symlink',
          relPath,
          mode: Number(st.mode & 0o777n),
          linkTarget: await fs.promises.readlink(absPath),
        });
        fileCount += 1;
      } else if (d.isFile()) {
        const st = await fs.promises.lstat(absPath, { bigint: true });
        if (st.isSymbolicLink()) {
          entries.set(relPath, {
            kind: 'symlink',
            relPath,
            mode: Number(st.mode & 0o777n),
            linkTarget: await fs.promises.readlink(absPath),
          });
          fileCount += 1;
        } else if (st.isFile()) {
          const entry = statToScanFileEntry(relPath, st);
          entries.set(relPath, entry);
          fileCount += 1;
          totalBytes += entry.size;
        }
      } else if (d.isDirectory()) {
        const st = await fs.promises.lstat(absPath);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          await walk(absPath, relPath, depth + 1);
        }
      }
    }
  };

  await walk(rootDir, '', 0);
  return { entries, fileCount, totalBytes, nowSec: now.sec, nowNsec: now.nsec };
}

function diffTreesNodeSync(
  liveDir: string,
  snapDir: string,
  strictHash: boolean,
): FolderDiffSummary {
  const snapScan = scanTreeNodeSync(snapDir);
  const liveScan = scanTreeNodeSync(liveDir);

  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  for (const [relPath, liveEntry] of liveScan.entries.entries()) {
    const snapEntry = snapScan.entries.get(relPath);
    if (!snapEntry) {
      added.push(relPath);
      continue;
    }
    if (liveEntry.kind !== snapEntry.kind) {
      modified.push(relPath);
      continue;
    }
    if (liveEntry.kind === 'symlink' && snapEntry.kind === 'symlink') {
      if (liveEntry.linkTarget !== snapEntry.linkTarget) {
        modified.push(relPath);
      }
      continue;
    }
    if (liveEntry.kind === 'file' && snapEntry.kind === 'file') {
      if (liveEntry.size !== snapEntry.size) {
        modified.push(relPath);
        continue;
      }
      if (!strictHash && liveEntry.size === 0) {
        continue;
      }
      const liveHash = hashRegularFileFastSync(path.join(liveDir, ...relPath.split('/'))).sha256;
      const snapHash = hashRegularFileFastSync(path.join(snapDir, ...relPath.split('/'))).sha256;
      if (liveHash !== snapHash) {
        modified.push(relPath);
      }
    }
  }

  for (const relPath of snapScan.entries.keys()) {
    if (!liveScan.entries.has(relPath)) {
      deleted.push(relPath);
    }
  }

  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted, skippedGit: true };
}

function diffManifestNodeSync(
  liveDir: string,
  manifest: ManifestV1,
  strictHash: boolean,
): FolderDiffSummary {
  const liveScan = scanTreeNodeSync(liveDir);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  for (const [relPath, liveEntry] of liveScan.entries.entries()) {
    const snapEntry = manifest.entries.get(relPath);
    if (!snapEntry) {
      added.push(relPath);
      continue;
    }
    if (liveEntry.kind !== snapEntry.kind) {
      modified.push(relPath);
      continue;
    }
    if (liveEntry.kind === 'symlink' && snapEntry.kind === 'symlink') {
      if (liveEntry.linkTarget !== snapEntry.linkTarget) {
        modified.push(relPath);
      }
      continue;
    }
    if (liveEntry.kind === 'file' && snapEntry.kind === 'file') {
      if (liveEntry.size !== snapEntry.size) {
        modified.push(relPath);
        continue;
      }
      if (
        !strictHash &&
        statTuplesEqual(liveEntry, snapEntry) &&
        isEntryNonRacy(liveEntry, manifest.snapStartSec, manifest.snapStartNsec)
      ) {
        continue;
      }
      const liveHash = hashRegularFileFastSync(path.join(liveDir, ...relPath.split('/'))).sha256;
      if (liveHash !== snapEntry.sha256) {
        modified.push(relPath);
      }
    }
  }

  for (const relPath of manifest.entries.keys()) {
    if (!liveScan.entries.has(relPath)) {
      deleted.push(relPath);
    }
  }

  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted, skippedGit: true };
}

async function diffManifestNodeAsync(
  liveDir: string,
  manifest: ManifestV1,
  strictHash: boolean,
): Promise<FolderDiffSummary> {
  const liveScan = await scanTreeNodeAsync(liveDir);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  let hashOps = 0;

  for (const [relPath, liveEntry] of liveScan.entries.entries()) {
    const snapEntry = manifest.entries.get(relPath);
    if (!snapEntry) {
      added.push(relPath);
      continue;
    }
    if (liveEntry.kind !== snapEntry.kind) {
      modified.push(relPath);
      continue;
    }
    if (liveEntry.kind === 'symlink' && snapEntry.kind === 'symlink') {
      if (liveEntry.linkTarget !== snapEntry.linkTarget) {
        modified.push(relPath);
      }
      continue;
    }
    if (liveEntry.kind === 'file' && snapEntry.kind === 'file') {
      if (liveEntry.size !== snapEntry.size) {
        modified.push(relPath);
        continue;
      }
      if (
        !strictHash &&
        statTuplesEqual(liveEntry, snapEntry) &&
        isEntryNonRacy(liveEntry, manifest.snapStartSec, manifest.snapStartNsec)
      ) {
        continue;
      }
      hashOps += 1;
      if (hashOps % 16 === 0) {
        await yieldEventLoop();
      }
      const liveHash = hashRegularFileFastSync(path.join(liveDir, ...relPath.split('/'))).sha256;
      if (liveHash !== snapEntry.sha256) {
        modified.push(relPath);
      }
    }
  }

  for (const relPath of manifest.entries.keys()) {
    if (!liveScan.entries.has(relPath)) {
      deleted.push(relPath);
    }
  }

  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted, skippedGit: true };
}

function isRegularBlobPresent(objectsDir: string, sha256: string): boolean {
  if (!SHA256_HEX_RE.test(sha256)) return false;
  const blobPath = path.join(objectsDir, sha256.slice(0, 2), sha256);
  try {
    const st = fs.lstatSync(blobPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function execTwoArgClonePromise(bin: string, src: string, dst: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(bin, [src, dst], { timeout: timeoutMs }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function copyRegularFileExclusiveNoFollow(srcFile: string, dstFile: string, mode: number): void {
  const srcFd = fs.openSync(srcFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const dstFd = fs.openSync(
      dstFile,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      mode & 0o777,
    );
    try {
      let n = 0;
      while ((n = fs.readSync(srcFd, SHARED_HASH_BUF, 0, SHARED_HASH_BUF.length, null)) > 0) {
        writeAllFdSync(dstFd, SHARED_HASH_BUF, n);
      }
      if (typeof process.getuid === 'function') {
        fs.fchmodSync(dstFd, mode & 0o777);
      }
    } finally {
      fs.closeSync(dstFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
}

async function sealBlobNodeFallback(
  liveFilePath: string,
  objectsDir: string,
  sha256: string,
  twoArgCloneBin: string | null,
  timeoutMs: number,
): Promise<{ cloned: boolean; usedApfsClone: boolean }> {
  const prefixDir = ensurePrivateUserDir(path.join(objectsDir, sha256.slice(0, 2)));
  const finalBlob = path.join(prefixDir, sha256);
  if (isRegularBlobPresent(objectsDir, sha256)) {
    return { cloned: false, usedApfsClone: false };
  }

  const tmpBlob = path.join(
    prefixDir,
    `.blob.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let usedApfsClone = false;
  try {
    if (twoArgCloneBin) {
      try {
        await execTwoArgClonePromise(twoArgCloneBin, liveFilePath, tmpBlob, timeoutMs);
        usedApfsClone = true;
      } catch {
        try {
          fs.rmSync(tmpBlob, { force: true });
        } catch {}
        usedApfsClone = false;
      }
    }
    if (!usedApfsClone) {
      copyRegularFileExclusiveNoFollow(liveFilePath, tmpBlob, 0o400);
    }
    if (typeof process.getuid === 'function') {
      fs.chmodSync(tmpBlob, 0o400);
    }
    try {
      // Non-overwriting atomic publish: immutable blob already exists -> keep existing
      fs.linkSync(tmpBlob, finalBlob);
      fs.unlinkSync(tmpBlob);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        try {
          fs.unlinkSync(tmpBlob);
        } catch {}
        return { cloned: false, usedApfsClone };
      }
      throw err;
    }
    return { cloned: true, usedApfsClone };
  } catch (err) {
    try {
      fs.rmSync(tmpBlob, { force: true });
    } catch {}
    throw err;
  }
}

async function casSealNodeAsync(
  liveDir: string,
  objectsDir: string,
  prevManifestPath: string | null,
  newManifestOut: string,
  twoArgCloneBin: string | null,
  timeoutMs: number,
): Promise<CasSealResult> {
  ensurePrivateUserDir(objectsDir);
  const prevManifest =
    prevManifestPath && prevManifestPath !== '-'
      ? await readManifestV1FileAsync(prevManifestPath)
      : null;

  const liveScan = await scanTreeNodeAsync(liveDir);
  const newEntries = new Map<string, ManifestEntry>();
  let reusedCount = 0;
  let clonedCount = 0;
  let anyCopyFallback = false;
  let anyApfsClone = false;
  let ops = 0;

  for (const [relPath, liveEntry] of liveScan.entries.entries()) {
    ops += 1;
    if (ops % 16 === 0) {
      await yieldEventLoop();
    }

    if (liveEntry.kind === 'symlink') {
      newEntries.set(relPath, liveEntry);
      continue;
    }

    const prevEntry = prevManifest?.entries.get(relPath);
    if (
      prevManifest &&
      prevEntry &&
      prevEntry.kind === 'file' &&
      statTuplesEqual(liveEntry, prevEntry) &&
      isEntryNonRacy(liveEntry, prevManifest.snapStartSec, prevManifest.snapStartNsec) &&
      isRegularBlobPresent(objectsDir, prevEntry.sha256)
    ) {
      newEntries.set(relPath, {
        ...liveEntry,
        sha256: prevEntry.sha256,
      });
      reusedCount += 1;
      continue;
    }

    const absFile = path.join(liveDir, ...relPath.split('/'));
    const { sha256 } = hashRegularFileFastSync(absFile);
    const sealed = await sealBlobNodeFallback(absFile, objectsDir, sha256, twoArgCloneBin, timeoutMs);
    if (sealed.cloned) {
      clonedCount += 1;
      if (sealed.usedApfsClone) anyApfsClone = true;
      else anyCopyFallback = true;
    }
    newEntries.set(relPath, {
      ...liveEntry,
      sha256,
    });
  }

  await writeManifestV1AtomicAsync(newManifestOut, {
    snapStartSec: liveScan.nowSec,
    snapStartNsec: liveScan.nowNsec,
    entries: newEntries,
  });

  const method: 'apfs_clonefile' | 'copy_fallback' =
    anyCopyFallback ? 'copy_fallback' : anyApfsClone || twoArgCloneBin !== null ? 'apfs_clonefile' : 'copy_fallback';

  return {
    fileCount: liveScan.fileCount,
    totalBytes: liveScan.totalBytes,
    reusedCount,
    clonedCount,
    method,
    snapStartSec: liveScan.nowSec,
    snapStartNsec: liveScan.nowNsec,
  };
}

// ---- Daemon Framing & Persistent Client ----

function encodeDaemonRequestFrame(cmd: string, args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`${cmd}\0${args.length}\0`, 'utf8')];
  for (const arg of args) {
    parts.push(Buffer.from(`${arg}\0`, 'utf8'));
  }
  return Buffer.concat(parts);
}

interface PendingDaemonRequest {
  resolve: (payload: Buffer) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Capability cache keyed by `<binaryPath>:<mtimeMs>:<size>` so legacy 2-arg `batonpass-clone`
 * binaries (which expect `argc == 3` and would misinterpret `--scan <dir>`!) are probed ONCE via
 * `--daemon` (`argc == 2` + `QUIT\00\0` + stdin EOF) and cleanly routed to pure Node.js fallback,
 * while an upgraded Turbo binary is detected automatically on replace.
 */
const turboCapabilityCache = new Map<string, boolean>();
/**
 * Separate capability cache for Turbo-v2 `DIFF_PATHS` daemon command so a Turbo-v1 binary
 * that supports `--daemon`/`DIFF_MANIFEST`/`CAS_SEAL` without `DIFF_PATHS` degrades ONLY
 * `DIFF_PATHS` cleanly to the non-blocking async Node fallback without poisoning `turboCapabilityCache`.
 */
const diffPathsCapabilityCache = new Map<string, boolean>();

function normalizeSafeDiffRelPath(relPath: string): string | null {
  const cleaned = relPath.replaceAll('\\', '/').trim();
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const segs = cleaned.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return null;
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || seg.includes('\0')) return null;
    if (isProtectedGitSegment(seg)) return null;
  }
  return segs.join('/');
}

async function hasSymlinkAncestorAsync(
  rootDir: string,
  relSegs: readonly string[],
): Promise<boolean> {
  let cur = rootDir;
  for (let i = 0; i < relSegs.length - 1; i += 1) {
    cur = path.join(cur, relSegs[i]!);
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function diffPathsManifestNodeAsync(
  liveDir: string,
  manifestPath: string,
  relPaths: readonly string[],
): Promise<PathDiffPatch> {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  const unchanged: string[] = [];
  let requiresFullScan = false;

  const targetSet = new Set<string>(relPaths);
  const lookup = await lookupManifestPathsAsync(manifestPath, targetSet);
  if (!lookup) {
    throw new Error(`Failed to read snapshot manifest: ${manifestPath}`);
  }

  let ops = 0;
  for (const relPath of targetSet) {
    ops += 1;
    if (ops % 32 === 0) {
      await yieldEventLoop();
    }

    const segs = relPath.split('/');
    if (await hasSymlinkAncestorAsync(liveDir, segs)) {
      requiresFullScan = true;
      continue;
    }
    if (lookup.directoryHits.has(relPath)) {
      requiresFullScan = true;
      continue;
    }

    const liveAbs = path.join(liveDir, ...segs);
    let liveKind: 'missing' | 'file' | 'symlink' | 'directory' = 'missing';
    let liveBigSt: fs.BigIntStats | null = null;
    let liveLinkTarget = '';
    try {
      liveBigSt = await fs.promises.lstat(liveAbs, { bigint: true });
      if (liveBigSt.isSymbolicLink()) {
        liveKind = 'symlink';
        liveLinkTarget = await fs.promises.readlink(liveAbs);
      } else if (liveBigSt.isDirectory()) {
        liveKind = 'directory';
      } else if (liveBigSt.isFile()) {
        liveKind = 'file';
      } else {
        liveKind = 'missing';
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        requiresFullScan = true;
        continue;
      }
      liveKind = 'missing';
    }

    if (liveKind === 'directory') {
      requiresFullScan = true;
      continue;
    }

    const mEntry = lookup.matched.get(relPath);
    if (liveKind === 'missing' && !mEntry) {
      unchanged.push(relPath);
      continue;
    }
    if (liveKind !== 'missing' && !mEntry) {
      added.push(relPath);
      continue;
    }
    if (liveKind === 'missing' && mEntry) {
      deleted.push(relPath);
      continue;
    }

    if (!mEntry) continue;
    if (liveKind !== mEntry.kind) {
      modified.push(relPath);
      continue;
    }
    if (liveKind === 'symlink' && mEntry.kind === 'symlink') {
      if (liveLinkTarget === mEntry.linkTarget) unchanged.push(relPath);
      else modified.push(relPath);
      continue;
    }

    if (liveKind === 'file' && mEntry.kind === 'file' && liveBigSt) {
      const liveSize = Number(liveBigSt.size);
      if (liveSize !== mEntry.size) {
        modified.push(relPath);
        continue;
      }
      const mtime = splitNs(liveBigSt.mtimeNs);
      const ctime = splitNs(liveBigSt.ctimeNs);
      const liveTuple = {
        dev: liveBigSt.dev,
        ino: liveBigSt.ino,
        size: liveSize,
        mtimeSec: mtime.sec,
        mtimeNsec: mtime.nsec,
        ctimeSec: ctime.sec,
        ctimeNsec: ctime.nsec,
      };
      if (
        statTuplesEqual(liveTuple, mEntry) &&
        isEntryNonRacy(liveTuple, lookup.snapStartSec, lookup.snapStartNsec)
      ) {
        unchanged.push(relPath);
        continue;
      }
      const { sha256 } = await hashRegularFileFastAsync(liveAbs);
      if (sha256 === mEntry.sha256) unchanged.push(relPath);
      else modified.push(relPath);
    }
  }

  return { added, modified, deleted, unchanged, requiresFullScan };
}

function binaryCacheKey(binPath: string): string | null {
  try {
    const st = fs.lstatSync(binPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    fs.accessSync(binPath, fs.constants.X_OK);
    return `${binPath}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function probeTurboSupportSync(bin: string, key: string): boolean {
  const cached = turboCapabilityCache.get(key);
  if (cached !== undefined) return cached;
  try {
    execFileSync(bin, ['--daemon'], {
      input: encodeDaemonRequestFrame('QUIT', []),
      timeout: 3_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    turboCapabilityCache.set(key, true);
    return true;
  } catch {
    turboCapabilityCache.set(key, false);
    return false;
  }
}

export class FastFsClient {
  private readonly binaryPath: string | null;
  private readonly timeoutMs: number;
  private daemonProc: ChildProcessWithoutNullStreams | null = null;
  private daemonBuffer: Buffer = Buffer.alloc(0);
  private daemonPending: PendingDaemonRequest | null = null;
  private daemonQueue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(opts: FastFsClientOptions = {}) {
    this.binaryPath = opts.binaryPath ? path.resolve(opts.binaryPath) : null;
    this.timeoutMs = Math.max(1_000, Math.floor(opts.timeoutMs ?? 30_000));
  }

  private getUsableBinaryKey(): { bin: string; key: string } | null {
    if (!this.binaryPath || this.disposed) return null;
    const key = binaryCacheKey(this.binaryPath);
    if (!key) return null;
    return { bin: this.binaryPath, key };
  }

  private canUseTurboNative(): { bin: string; key: string } | null {
    const info = this.getUsableBinaryKey();
    if (!info) return null;
    if (!probeTurboSupportSync(info.bin, info.key)) return null;
    return info;
  }

  /** Returns true when a valid executable `batonpass-clone` binary is present on disk. */
  hasBinary(): boolean {
    return this.getUsableBinaryKey() !== null;
  }

  /** Returns true when the native persistent `--daemon` process is currently spawned and alive. */
  isDaemonRunning(): boolean {
    return this.daemonProc !== null && this.daemonProc.exitCode === null && !this.daemonProc.killed;
  }

  /**
   * Cleanly shuts down any running `--daemon` child process (`QUIT` frame + stdin EOF),
   * guaranteeing zero orphan processes or lingering event-loop handles.
   */
  dispose(): void {
    this.disposed = true;
    this.teardownDaemon(new Error('FastFsClient disposed'), true);
  }

  private teardownDaemon(err: Error, sendQuit: boolean): void {
    const proc = this.daemonProc;
    this.daemonProc = null;
    this.daemonBuffer = Buffer.alloc(0);

    if (this.daemonPending) {
      const pending = this.daemonPending;
      this.daemonPending = null;
      clearTimeout(pending.timer);
      pending.reject(err);
    }

    if (proc) {
      try {
        if (sendQuit && proc.stdin.writable) {
          proc.stdin.write(encodeDaemonRequestFrame('QUIT', []));
          proc.stdin.end();
        } else {
          proc.stdin.destroy();
        }
      } catch {}
      try {
        proc.stdout.destroy();
      } catch {}
      try {
        proc.stderr.destroy();
      } catch {}
      if (proc.exitCode === null && !proc.killed) {
        try {
          proc.kill('SIGTERM');
        } catch {}
      }
    }
  }

  private refDaemonForActiveRequest(proc: ChildProcessWithoutNullStreams): void {
    (proc.stdout as unknown as { ref?: () => void }).ref?.();
  }

  private unrefDaemonHandles(proc: ChildProcessWithoutNullStreams): void {
    proc.unref();
    (proc.stdin as unknown as { unref?: () => void }).unref?.();
    (proc.stdout as unknown as { unref?: () => void }).unref?.();
    (proc.stderr as unknown as { unref?: () => void }).unref?.();
  }

  private ensureDaemonSpawned(bin: string, binKey: string): ChildProcessWithoutNullStreams {
    if (this.daemonProc && this.daemonProc.exitCode === null && !this.daemonProc.killed) {
      return this.daemonProc;
    }

    const proc = spawn(bin, ['--daemon'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.daemonProc = proc;
    this.daemonBuffer = Buffer.alloc(0);

    let stderrBuf = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString('utf8');
      }
    });

    proc.stdout.on('data', (chunk: Buffer) => {
      if (this.daemonProc !== proc) return;
      this.daemonBuffer =
        this.daemonBuffer.length === 0 ? chunk : Buffer.concat([this.daemonBuffer, chunk]);
      this.tryDrainDaemonResponse();
    });

    proc.on('error', (err) => {
      if (this.daemonProc === proc) {
        this.teardownDaemon(err, false);
      }
    });

    proc.on('exit', (code, signal) => {
      // If daemon exited immediately with usage/invalid-arg error (legacy 2-arg binary), mark unsupported
      if (
        code !== null &&
        code !== 0 &&
        /usage|unknown|invalid|two arguments/i.test(stderrBuf)
      ) {
        turboCapabilityCache.set(binKey, false);
      }
      if (this.daemonProc === proc) {
        this.teardownDaemon(
          new Error(
            `batonpass-clone --daemon exited unexpectedly (code=${code}, signal=${signal}): ${stderrBuf.trim()}`,
          ),
          false,
        );
      }
    });

    this.unrefDaemonHandles(proc);
    return proc;
  }

  private tryDrainDaemonResponse(): void {
    const pending = this.daemonPending;
    if (!pending) return;

    const nlIdx = this.daemonBuffer.indexOf(0x0a); // '\n'
    if (nlIdx === -1) return;

    const header = this.daemonBuffer.subarray(0, nlIdx).toString('utf8');
    const match = /^(OK|ERR)\t(\d+)$/.exec(header);
    if (!match) {
      this.teardownDaemon(new Error(`Malformed --daemon response header: "${header}"`), false);
      return;
    }
    const status = match[1]!;
    const byteLen = Number(match[2]!);
    if (!Number.isSafeInteger(byteLen) || byteLen < 0 || byteLen > MAX_MANIFEST_BYTES) {
      this.teardownDaemon(new Error(`Invalid --daemon response byteLen: ${byteLen}`), false);
      return;
    }

    const totalFrameBytes = nlIdx + 1 + byteLen;
    if (this.daemonBuffer.length < totalFrameBytes) {
      return; // wait for remaining bytes
    }

    const payload = Buffer.from(this.daemonBuffer.subarray(nlIdx + 1, totalFrameBytes));
    this.daemonBuffer =
      this.daemonBuffer.length === totalFrameBytes
        ? Buffer.alloc(0)
        : Buffer.from(this.daemonBuffer.subarray(totalFrameBytes));

    this.daemonPending = null;
    clearTimeout(pending.timer);
    if (this.daemonProc) {
      this.unrefDaemonHandles(this.daemonProc);
    }

    if (status === 'OK') {
      pending.resolve(payload);
    } else {
      pending.reject(new Error(payload.toString('utf8').trim() || 'batonpass-clone --daemon ERR'));
    }
  }

  private sendDaemonCommandOnce(
    bin: string,
    binKey: string,
    cmd: string,
    args: readonly string[],
  ): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = this.ensureDaemonSpawned(bin, binKey);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const timer = setTimeout(() => {
        this.teardownDaemon(
          new Error(`batonpass-clone --daemon command "${cmd}" timed out after ${this.timeoutMs}ms`),
          false,
        );
      }, this.timeoutMs);

      // Keep the event loop alive strictly while a request is in flight; unref again immediately on completion
      this.refDaemonForActiveRequest(proc);
      this.daemonPending = { resolve, reject, timer };
      const frame = encodeDaemonRequestFrame(cmd, args);
      try {
        proc.stdin.write(frame, (writeErr) => {
          if (writeErr && this.daemonPending?.reject === reject) {
            this.teardownDaemon(writeErr, false);
          }
        });
      } catch (err) {
        this.teardownDaemon(err instanceof Error ? err : new Error(String(err)), false);
      }
    });
  }

  private runDaemonCommand(cmd: string, args: readonly string[]): Promise<Buffer | null> {
    const run = this.daemonQueue.then(async () => {
      const turbo = this.canUseTurboNative();
      if (!turbo) return null;

      try {
        return await this.sendDaemonCommandOnce(turbo.bin, turbo.key, cmd, args);
      } catch (firstErr) {
        if (this.disposed) throw firstErr;
        if (turboCapabilityCache.get(turbo.key) === false) {
          return null;
        }
        // If the process crashed mid-flight, retry once on a freshly spawned daemon;
        // if the fresh daemon ALSO fails immediately, mark unsupported only on protocol/startup error
        if (!this.isDaemonRunning()) {
          try {
            return await this.sendDaemonCommandOnce(turbo.bin, turbo.key, cmd, args);
          } catch (retryErr) {
            const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            if (/exited unexpectedly|Malformed --daemon/i.test(msg)) {
              turboCapabilityCache.set(turbo.key, false);
              return null;
            }
            throw retryErr;
          }
        }
        throw firstErr;
      }
    });
    this.daemonQueue = run.catch(() => {});
    return run;
  }

  private execSyncTurbo(args: readonly string[]): Buffer | null {
    const turbo = this.canUseTurboNative();
    if (!turbo) return null;
    try {
      return execFileSync(turbo.bin, [...args], {
        timeout: this.timeoutMs,
        maxBuffer: MAX_MANIFEST_BYTES,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const stderrStr =
        err && typeof err === 'object' && 'stderr' in err
          ? String((err as { stderr?: Buffer | string }).stderr ?? '')
          : '';
      if (/usage|unknown|invalid|two arguments/i.test(stderrStr)) {
        turboCapabilityCache.set(turbo.key, false);
        return null;
      }
      throw err;
    }
  }

  // ---- High-Level Operations (Native Turbo -> Pure Node Fast Fallback) ----

  scanSync(rootDir: string): ScanTreeResult {
    const out = this.execSyncTurbo(['--scan', rootDir]);
    if (out) {
      return parseScanOutput(out);
    }
    return scanTreeNodeSync(rootDir);
  }

  async scanAsync(rootDir: string): Promise<ScanTreeResult> {
    const out = await this.runDaemonCommand('SCAN', [rootDir]);
    if (out) {
      return parseScanOutput(out);
    }
    return await scanTreeNodeAsync(rootDir);
  }

  diffSync(
    liveDir: string,
    snapDir: string,
    opts?: { strictHash?: boolean },
  ): FolderDiffSummary {
    const args = opts?.strictHash
      ? ['--diff', liveDir, snapDir, '--strict-hash']
      : ['--diff', liveDir, snapDir];
    const out = this.execSyncTurbo(args);
    if (out) {
      return parseDiffOutput(out);
    }
    return diffTreesNodeSync(liveDir, snapDir, opts?.strictHash === true);
  }

  async diffAsync(
    liveDir: string,
    snapDir: string,
    opts?: { strictHash?: boolean },
  ): Promise<FolderDiffSummary> {
    const args = opts?.strictHash ? [liveDir, snapDir, '--strict-hash'] : [liveDir, snapDir];
    const out = await this.runDaemonCommand('DIFF', args);
    if (out) {
      return parseDiffOutput(out);
    }
    // Non-blocking fallback when native daemon unavailable
    const snapScan = await scanTreeNodeAsync(snapDir);
    const liveScan = await scanTreeNodeAsync(liveDir);
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    let hashOps = 0;

    for (const [relPath, liveEntry] of liveScan.entries.entries()) {
      const snapEntry = snapScan.entries.get(relPath);
      if (!snapEntry) {
        added.push(relPath);
        continue;
      }
      if (liveEntry.kind !== snapEntry.kind) {
        modified.push(relPath);
        continue;
      }
      if (liveEntry.kind === 'symlink' && snapEntry.kind === 'symlink') {
        if (liveEntry.linkTarget !== snapEntry.linkTarget) modified.push(relPath);
        continue;
      }
      if (liveEntry.kind === 'file' && snapEntry.kind === 'file') {
        if (liveEntry.size !== snapEntry.size) {
          modified.push(relPath);
          continue;
        }
        if (!opts?.strictHash && liveEntry.size === 0) continue;
        hashOps += 1;
        if (hashOps % 16 === 0) await yieldEventLoop();
        const liveHash = hashRegularFileFastSync(path.join(liveDir, ...relPath.split('/'))).sha256;
        const snapHash = hashRegularFileFastSync(path.join(snapDir, ...relPath.split('/'))).sha256;
        if (liveHash !== snapHash) modified.push(relPath);
      }
    }
    for (const relPath of snapScan.entries.keys()) {
      if (!liveScan.entries.has(relPath)) deleted.push(relPath);
    }
    added.sort();
    modified.sort();
    deleted.sort();
    return { added, modified, deleted, skippedGit: true };
  }

  diffManifestSync(
    liveDir: string,
    manifestPath: string,
    objectsDir: string,
    opts?: { strictHash?: boolean },
  ): FolderDiffSummary {
    const args = opts?.strictHash
      ? ['--diff-manifest', liveDir, manifestPath, objectsDir, '--strict-hash']
      : ['--diff-manifest', liveDir, manifestPath, objectsDir];
    const out = this.execSyncTurbo(args);
    if (out) {
      return parseDiffOutput(out);
    }
    const manifest = readManifestV1File(manifestPath);
    if (!manifest) {
      throw new Error(`Failed to read snapshot manifest: ${manifestPath}`);
    }
    return diffManifestNodeSync(liveDir, manifest, opts?.strictHash === true);
  }

  async diffManifestAsync(
    liveDir: string,
    manifestPath: string,
    objectsDir: string,
    opts?: { strictHash?: boolean },
  ): Promise<FolderDiffSummary> {
    const args = opts?.strictHash
      ? [liveDir, manifestPath, objectsDir, '--strict-hash']
      : [liveDir, manifestPath, objectsDir];
    const out = await this.runDaemonCommand('DIFF_MANIFEST', args);
    if (out) {
      return parseDiffOutput(out);
    }
    const manifest = await readManifestV1FileAsync(manifestPath);
    if (!manifest) {
      throw new Error(`Failed to read snapshot manifest: ${manifestPath}`);
    }
    return await diffManifestNodeAsync(liveDir, manifest, opts?.strictHash === true);
  }

  /**
   * Turbo-v2 O(K log N) point-to-point path diff against a V1 manifest (`manifest.nul` / `stat-index.nul`).
   * Routes through the persistent `--daemon` `DIFF_PATHS` command (0 disk manifest reads via C LRU cache,
   * `< 1 ms` on 20,000-file trees); seamlessly falls back to a chunked, event-loop-yielding Node.js scanner
   * when running against older binaries or non-macOS hosts.
   */
  async diffPathsManifestAsync(
    liveDir: string,
    manifestPath: string,
    objectsDir: string,
    relPaths: readonly string[],
  ): Promise<PathDiffPatch> {
    const normalizedSet = new Set<string>();
    for (const raw of relPaths) {
      const norm = normalizeSafeDiffRelPath(raw);
      if (norm) normalizedSet.add(norm);
    }
    const normalized = [...normalizedSet];
    if (normalized.length === 0) {
      return { added: [], modified: [], deleted: [], unchanged: [], requiresFullScan: false };
    }

    const turbo = this.canUseTurboNative();
    if (turbo && diffPathsCapabilityCache.get(turbo.key) !== false) {
      const objectsArg = objectsDir && objectsDir.length > 0 ? objectsDir : '-';
      try {
        // Chunk large requests so argv never nears daemon limits while keeping small K in a single IPC round-trip
        const CHUNK_SIZE = 512;
        if (normalized.length <= CHUNK_SIZE) {
          const out = await this.runDaemonCommand('DIFF_PATHS', [
            liveDir,
            manifestPath,
            objectsArg,
            ...normalized,
          ]);
          if (out) {
            diffPathsCapabilityCache.set(turbo.key, true);
            return parseDiffPathsOutput(out);
          }
        } else {
          const merged: PathDiffPatch = {
            added: [],
            modified: [],
            deleted: [],
            unchanged: [],
            requiresFullScan: false,
          };
          let usedNative = false;
          for (let offset = 0; offset < normalized.length; offset += CHUNK_SIZE) {
            const slice = normalized.slice(offset, offset + CHUNK_SIZE);
            const out = await this.runDaemonCommand('DIFF_PATHS', [
              liveDir,
              manifestPath,
              objectsArg,
              ...slice,
            ]);
            if (!out) {
              usedNative = false;
              break;
            }
            usedNative = true;
            const part = parseDiffPathsOutput(out);
            merged.added.push(...part.added);
            merged.modified.push(...part.modified);
            merged.deleted.push(...part.deleted);
            merged.unchanged.push(...part.unchanged);
            if (part.requiresFullScan) {
              merged.requiresFullScan = true;
              break;
            }
          }
          if (usedNative) {
            diffPathsCapabilityCache.set(turbo.key, true);
            return merged;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/unknown daemon command|unknown cmd|unknown command|unsupported/i.test(msg)) {
          diffPathsCapabilityCache.set(turbo.key, false);
        } else {
          throw err;
        }
      }
    }

    return await diffPathsManifestNodeAsync(liveDir, manifestPath, normalized);
  }

  async casSealAsync(
    liveDir: string,
    objectsDir: string,
    prevManifestPath: string | null,
    newManifestOut: string,
    opts?: { copyFallback?: boolean },
  ): Promise<CasSealResult> {
    const prevArg = prevManifestPath ?? '-';
    const args = opts?.copyFallback
      ? [liveDir, objectsDir, prevArg, newManifestOut, '--copy-fallback']
      : [liveDir, objectsDir, prevArg, newManifestOut];
    const out = await this.runDaemonCommand('CAS_SEAL', args);
    if (out) {
      return parseCasSealOutput(out);
    }
    const usable = this.getUsableBinaryKey();
    return await casSealNodeAsync(
      liveDir,
      objectsDir,
      prevManifestPath,
      newManifestOut,
      usable ? usable.bin : null,
      this.timeoutMs,
    );
  }

  async hashBatchAsync(absPaths: readonly string[]): Promise<HashBatchItemResult[]> {
    if (absPaths.length === 0) return [];
    const out = await this.runDaemonCommand('HASH_BATCH', absPaths);
    if (out) {
      return parseHashBatchOutput(out);
    }
    const results: HashBatchItemResult[] = [];
    for (let i = 0; i < absPaths.length; i += 1) {
      if (i > 0 && i % 16 === 0) await yieldEventLoop();
      try {
        const { sha256, size } = hashRegularFileFastSync(absPaths[i]!);
        results.push({ ok: true, sha256, size });
      } catch (err) {
        const num =
          err && typeof err === 'object' && 'errno' in err && typeof (err as { errno?: unknown }).errno === 'number'
            ? Math.abs((err as { errno: number }).errno)
            : 1;
        results.push({ ok: false, errno: num });
      }
    }
    return results;
  }

  async cloneBatchAsync(
    pairs: readonly { src: string; dst: string }[],
    opts?: { skipExisting?: boolean },
  ): Promise<CloneBatchItemResult[]> {
    if (pairs.length === 0) return [];
    const args: string[] = [];
    if (opts?.skipExisting) args.push('--skip-existing');
    for (const pair of pairs) {
      args.push(pair.src, pair.dst);
    }
    const out = await this.runDaemonCommand('CLONE_BATCH', args);
    if (out) {
      return parseCloneBatchOutput(out);
    }

    // Fallback: use legacy 2-arg batonpass-clone binary if present, else signal error so caller copies safely
    const usable = this.getUsableBinaryKey();
    const results: CloneBatchItemResult[] = [];
    for (const pair of pairs) {
      if (opts?.skipExisting) {
        try {
          fs.lstatSync(pair.dst);
          results.push('EXISTS');
          continue;
        } catch {}
      }
      if (!usable) {
        results.push({ error: 18 }); // EXDEV-like fallback trigger
        continue;
      }
      try {
        const srcSt = fs.lstatSync(pair.src);
        if (srcSt.isSymbolicLink()) {
          results.push({ error: 40 }); // ELOOP
          continue;
        }
        await execTwoArgClonePromise(usable.bin, pair.src, pair.dst, this.timeoutMs);
        results.push('OK');
      } catch {
        results.push({ error: 18 });
      }
    }
    return results;
  }
}
