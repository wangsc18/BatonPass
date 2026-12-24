/**
 * M2 §2.1: Single-File Candidate Store (`FileCandidateStore`).
 * (`HARNESS_OF_HARNESSES_LANDING_FINAL.md` §2.1, `HARNESS_OF_HARNESSES_LANDING_REVIEW.md` §4.1).
 *
 * Security & scope invariants:
 * - Forks strictly ONE selected working file inside the SAME already-authorized shared directory
 *   (e.g. `路线.xlsx` -> `路线 · 乙（访客入口）.xlsx`). Zero new VirtioFS mounts, zero Swift edits,
 *   zero exposure of sibling files.
 * - Rejects path traversal, cross-directory targets, symlinks, and overwriting existing files
 *   (`O_CREAT | O_EXCL | O_NOFOLLOW`).
 * - Always stamps `FILE_CANDIDATE_SCOPE_NOTICE` verbatim on every candidate record.
 * - Persists registry atomically with `0o600` inside a verified `0o700` persistent directory
 *   (rejecting `Library/Caches`).
 * - Side-by-side comparison reports each candidate's declared premise & input version honestly,
 *   NEVER making unproven claims like "各支从未改过".
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FILE_CANDIDATE_SCOPE_NOTICE,
  type FileCandidateRecord,
} from '@batonpass/protocol';
import { writeAllFdSync } from './fast-fs-client.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';
import { sanitizeTrajectoryText } from './trajectory-store.js';

export const DEFAULT_FILE_CANDIDATES_PATH = path.join(
  DEFAULT_USER_STATE_DIR,
  'file-candidates.json',
);
export const MAX_FILE_CANDIDATE_REGISTRY_BYTES = 4 * 1024 * 1024; // 4 MiB
export const SIDE_BY_SIDE_HONEST_DISCLAIMER =
  '仅展示各方声明的前提与起点输入文件版本；引用同一输入文件不能保证各助手遵循同一规则或未做其他改动。';

export type FileCandidateErrorCode =
  | 'UNSAFE_STORAGE_PATH'
  | 'INVALID_SOURCE_FILE'
  | 'INVALID_CANDIDATE_NAME'
  | 'PATH_ESCAPE'
  | 'CANDIDATE_EXISTS'
  | 'INVALID_PREMISE'
  | 'CANDIDATE_NOT_FOUND'
  | 'INVALID_STORE'
  | 'CAPACITY_EXCEEDED';

export class FileCandidateError extends Error {
  readonly code: FileCandidateErrorCode;

  constructor(code: FileCandidateErrorCode, message: string) {
    super(message);
    this.name = 'FileCandidateError';
    this.code = code;
  }
}

export interface FileCandidateStoreOptions {
  /** Override `0o600` persistent registry path (default `~/.batonpass/file-candidates.json`). */
  storePath?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface CreateFileCandidateInput {
  candidateId?: string;
  taskId?: string;
  branchId: string;
  /** Selected single working file inside an already-authorized shared directory. */
  sourceFilePath: string;
  /**
   * Explicit candidate filename (basename only, same directory as `sourceFilePath`).
   * If omitted, derived from `sourceFilePath` + `candidateLabel`, e.g. `路线 · 乙（访客入口）.xlsx`.
   */
  candidateFileName?: string;
  /** Human-readable route label used when `candidateFileName` is omitted (e.g. `"乙（访客入口）"`). */
  candidateLabel?: string;
  /** Optional authorized shared directory root; verifies source & candidate stay strictly inside it. */
  authorizedRootDir?: string;
  /** Declared premise for this candidate route (required). */
  declaredPremise: string;
  /** Human-readable input version reference (defaults to `sha256:<short>`). */
  inputVersionRef?: string;
  /** Creator identifier (e.g. `"host-user"`). */
  creator: string;
  creatorIdentityStatus?: 'host_user' | 'unverified';
}

export interface ListFileCandidatesFilter {
  sourceFilePath?: string;
  branchId?: string;
  taskId?: string;
  status?: FileCandidateRecord['status'];
  includeArchived?: boolean;
}

export interface SideBySideComparisonOptions {
  /** Optional declared premise for the main/source route (e.g. `"按注册地址排路"`). */
  sourceDeclaredPremise?: string;
  /** Optional version reference for the source file. */
  sourceInputVersionRef?: string;
  /** Optional label for the main/source route (defaults to basename). */
  sourceLabel?: string;
}

export interface SideBySideRouteEntry {
  routeRole: 'source' | 'candidate';
  candidateId?: string;
  label: string;
  filePath: string;
  fileName: string;
  declaredPremise: string | null;
  inputVersionRef: string;
  baselineDigest: string;
  currentDigest: string | null;
  missingOnDisk: boolean;
  creator?: string;
  creatorIdentityStatus?: 'host_user' | 'unverified';
  status: 'active' | 'archived' | 'superseded';
  rejectedReason?: string;
  scopeNotice?: string;
}

export interface SideBySideComparisonView {
  sourceFilePath: string;
  generatedAt: number;
  /** True only when every compared candidate recorded the exact same cryptographic `baselineDigest`. */
  sharedStartingInputDigest: string | null;
  /** Mandatory honest disclaimer (never claims "各支从未改过"). */
  honestDisclaimer: string;
  scopeNotice: string;
  routes: SideBySideRouteEntry[];
}

interface PersistedFileCandidatesFile {
  version: 1;
  candidates: FileCandidateRecord[];
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(dirFd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM' && code !== 'ENOTSUP') {
      throw err;
    }
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd);
      } catch {}
    }
  }
}

function assertNonCacheStorePath(storePath: string): string {
  const resolved = path.resolve(storePath);
  const homeCaches = path.resolve(os.homedir(), 'Library', 'Caches').replace(/\\/g, '/').toLowerCase();
  const normalized = resolved.replace(/\\/g, '/').toLowerCase();
  if (
    normalized === homeCaches ||
    normalized.startsWith(`${homeCaches}/`) ||
    /(^|\/)library\/caches(\/|$)/i.test(normalized)
  ) {
    throw new FileCandidateError(
      'UNSAFE_STORAGE_PATH',
      `Refusing file-candidate registry inside Library/Caches: "${resolved}"`,
    );
  }
  return resolved;
}

function cloneCandidate(rec: FileCandidateRecord): FileCandidateRecord {
  return { ...rec };
}

function writeRegistryAtomic0600(storePath: string, data: PersistedFileCandidatesFile): void {
  const resolvedPath = path.resolve(storePath);
  const parentDir = ensurePrivateUserDir(path.dirname(resolvedPath));

  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new FileCandidateError(
        'INVALID_STORE',
        `Refusing unsafe file-candidate registry target (symlink or non-file): ${resolvedPath}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
  if (payload.length > MAX_FILE_CANDIDATE_REGISTRY_BYTES) {
    throw new FileCandidateError(
      'CAPACITY_EXCEEDED',
      `File-candidate registry exceeds ${MAX_FILE_CANDIDATE_REGISTRY_BYTES} bytes`,
    );
  }

  const tmpPath = path.join(
    parentDir,
    `.file-candidates.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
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
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, resolvedPath);
  fsyncDirectoryBestEffort(parentDir);
}

function deriveCandidateFileName(sourceFilePath: string, label: string): string {
  const base = path.basename(sourceFilePath);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const cleanLabel = label.replace(/[\0/\\]/g, '').trim();
  if (!cleanLabel) {
    throw new FileCandidateError('INVALID_CANDIDATE_NAME', 'candidateLabel cannot be empty');
  }
  return `${stem} · ${cleanLabel}${ext}`;
}

function validateSingleDirCandidateFileName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    path.basename(trimmed) !== trimmed
  ) {
    throw new FileCandidateError(
      'INVALID_CANDIDATE_NAME',
      `Candidate filename must be a clean basename within the same directory (got "${name}")`,
    );
  }
  return trimmed;
}

function isPathInsideDir(childRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, childRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readCurrentFileDigest(filePath: string): string | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return sha256Buffer(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

export class FileCandidateStore {
  readonly storePath: string;
  private readonly now: () => number;
  private readonly candidates = new Map<string, FileCandidateRecord>();
  private readonly order: string[] = [];

  constructor(opts: FileCandidateStoreOptions = {}) {
    this.storePath = assertNonCacheStorePath(opts.storePath ?? DEFAULT_FILE_CANDIDATES_PATH);
    this.now = opts.now ?? (() => Date.now());
    ensurePrivateUserDir(path.dirname(this.storePath));
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(this.storePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new FileCandidateError(
        'INVALID_STORE',
        `Refusing unsafe file-candidate registry (symlink or non-file): ${this.storePath}`,
      );
    }
    if (lst.size > MAX_FILE_CANDIDATE_REGISTRY_BYTES) {
      throw new FileCandidateError(
        'CAPACITY_EXCEEDED',
        `File-candidate registry exceeds ${MAX_FILE_CANDIDATE_REGISTRY_BYTES} bytes`,
      );
    }

    const raw = fs.readFileSync(this.storePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new FileCandidateError(
        'INVALID_STORE',
        `Corrupt file-candidate registry JSON: ${(err as Error).message}`,
      );
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      (parsed as PersistedFileCandidatesFile).version !== 1 ||
      !Array.isArray((parsed as PersistedFileCandidatesFile).candidates)
    ) {
      throw new FileCandidateError('INVALID_STORE', 'Invalid file-candidate registry structure');
    }

    for (const rawRec of (parsed as PersistedFileCandidatesFile).candidates) {
      if (!rawRec?.candidateId || !rawRec.sourceFilePath || !rawRec.candidateFilePath) continue;
      this.candidates.set(rawRec.candidateId, {
        ...cloneCandidate(rawRec),
        scopeNotice: FILE_CANDIDATE_SCOPE_NOTICE,
      });
      this.order.push(rawRec.candidateId);
    }
  }

  private commitCandidateState(
    nextCandidates: Map<string, FileCandidateRecord>,
    nextOrder: string[],
  ): void {
    const fileData: PersistedFileCandidatesFile = {
      version: 1,
      candidates: nextOrder
        .map((id) => nextCandidates.get(id))
        .filter((c): c is FileCandidateRecord => Boolean(c))
        .map((c) => cloneCandidate(c)),
    };
    writeRegistryAtomic0600(this.storePath, fileData);

    this.candidates.clear();
    for (const [k, v] of nextCandidates.entries()) {
      this.candidates.set(k, v);
    }
    this.order.length = 0;
    this.order.push(...nextOrder);
  }

  /**
   * Duplicates a single selected working file inside the SAME already-authorized shared directory.
   * Refuses symlinks, directory escapes, and overwriting any existing file.
   */
  createFileCandidate(input: CreateFileCandidateInput): FileCandidateRecord {
    const branchId = sanitizeTrajectoryText(input.branchId, 96);
    if (!branchId) {
      throw new FileCandidateError('INVALID_SOURCE_FILE', 'branchId is required');
    }
    const declaredPremise = sanitizeTrajectoryText(input.declaredPremise, 400);
    if (!declaredPremise) {
      throw new FileCandidateError(
        'INVALID_PREMISE',
        'declaredPremise is required when creating a file candidate',
      );
    }
    const creator = sanitizeTrajectoryText(input.creator, 96);
    if (!creator) {
      throw new FileCandidateError('INVALID_SOURCE_FILE', 'creator is required');
    }

    const resolvedSource = path.resolve(input.sourceFilePath);
    let sourceStat: fs.Stats;
    try {
      sourceStat = fs.lstatSync(resolvedSource);
    } catch (err) {
      throw new FileCandidateError(
        'INVALID_SOURCE_FILE',
        `Source file not accessible at "${resolvedSource}": ${(err as Error).message}`,
      );
    }
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      throw new FileCandidateError(
        'INVALID_SOURCE_FILE',
        `Refusing symlink or non-file source: "${resolvedSource}"`,
      );
    }

    const sourceDirReal = fs.realpathSync(path.dirname(resolvedSource));
    const canonicalSourcePath = path.join(sourceDirReal, path.basename(resolvedSource));

    if (input.authorizedRootDir) {
      let rootReal: string;
      try {
        rootReal = fs.realpathSync(path.resolve(input.authorizedRootDir));
      } catch (err) {
        throw new FileCandidateError(
          'PATH_ESCAPE',
          `Authorized root directory is invalid: ${(err as Error).message}`,
        );
      }
      if (!isPathInsideDir(sourceDirReal, rootReal)) {
        throw new FileCandidateError(
          'PATH_ESCAPE',
          `Source file "${resolvedSource}" lies outside authorized shared directory "${rootReal}"`,
        );
      }
    }

    const candidateFileName = validateSingleDirCandidateFileName(
      input.candidateFileName ??
        deriveCandidateFileName(
          canonicalSourcePath,
          input.candidateLabel ?? `候选-${crypto.randomBytes(2).toString('hex')}`,
        ),
    );
    const candidateFilePath = path.join(sourceDirReal, candidateFileName);

    if (path.dirname(path.resolve(candidateFilePath)) !== sourceDirReal) {
      throw new FileCandidateError(
        'PATH_ESCAPE',
        `Candidate path "${candidateFilePath}" escaped source directory "${sourceDirReal}"`,
      );
    }
    if (path.resolve(candidateFilePath) === path.resolve(canonicalSourcePath)) {
      throw new FileCandidateError(
        'CANDIDATE_EXISTS',
        `Candidate file path must differ from source file "${canonicalSourcePath}"`,
      );
    }

    const sourceBytes = fs.readFileSync(canonicalSourcePath);
    const baselineDigest = sha256Buffer(sourceBytes);
    const ts = this.now();
    const candidateId =
      sanitizeTrajectoryText(input.candidateId, 96) ||
      `cand_${ts.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    if (this.candidates.has(candidateId)) {
      throw new FileCandidateError(
        'CANDIDATE_EXISTS',
        `Candidate ID "${candidateId}" already exists`,
      );
    }

    // Create candidate file atomically with O_CREAT | O_EXCL | O_NOFOLLOW (never overwrites!).
    const fileMode = (sourceStat.mode & 0o777) || 0o644;
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);

    let fd: number;
    try {
      fd = fs.openSync(candidateFilePath, flags, fileMode);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new FileCandidateError(
          'CANDIDATE_EXISTS',
          `Refusing to overwrite existing file at "${candidateFilePath}"`,
        );
      }
      throw err;
    }

    try {
      writeAllFdSync(fd, sourceBytes, sourceBytes.length);
      fs.fsyncSync(fd);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {}
      try {
        fs.unlinkSync(candidateFilePath);
      } catch {}
      throw err;
    }
    fs.closeSync(fd);
    fsyncDirectoryBestEffort(sourceDirReal);

    const taskId = sanitizeTrajectoryText(input.taskId, 96) || undefined;
    const inputVersionRef =
      sanitizeTrajectoryText(input.inputVersionRef, 120) ||
      `sha256:${baselineDigest.slice(0, 12)}`;

    const record: FileCandidateRecord = {
      version: 1,
      candidateId,
      ...(taskId ? { taskId } : {}),
      branchId,
      sourceFilePath: canonicalSourcePath,
      candidateFilePath,
      candidateFileName,
      baselineDigest,
      inputVersionRef,
      declaredPremise,
      creator,
      creatorIdentityStatus: input.creatorIdentityStatus ?? 'host_user',
      scopeNotice: FILE_CANDIDATE_SCOPE_NOTICE,
      status: 'active',
      createdAt: ts,
      updatedAt: ts,
    };

    const nextCandidates = new Map(this.candidates);
    nextCandidates.set(candidateId, record);
    const nextOrder = [...this.order, candidateId];

    try {
      this.commitCandidateState(nextCandidates, nextOrder);
    } catch (err) {
      // Clean up newly created file so failed registry persistence never leaves an untracked copy.
      try {
        fs.unlinkSync(candidateFilePath);
      } catch {}
      throw err;
    }

    return cloneCandidate(record);
  }

  /**
   * Builds a side-by-side comparison summary shown ONLY when comparing multiple routes.
   * Reports each route's declared premise and input version honestly, without ever claiming
   * "各支从未改过".
   */
  buildSideBySideComparison(
    sourceFilePath: string,
    candidateIds: string[],
    opts: SideBySideComparisonOptions = {},
  ): SideBySideComparisonView {
    const resolvedSource = (() => {
      const abs = path.resolve(sourceFilePath);
      try {
        return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
      } catch {
        return abs;
      }
    })();

    const selected: FileCandidateRecord[] = [];
    for (const id of candidateIds) {
      const rec = this.candidates.get(id);
      if (!rec) {
        throw new FileCandidateError('CANDIDATE_NOT_FOUND', `Candidate "${id}" not found`);
      }
      if (path.resolve(rec.sourceFilePath) !== path.resolve(resolvedSource)) {
        throw new FileCandidateError(
          'INVALID_SOURCE_FILE',
          `Candidate "${id}" belongs to "${rec.sourceFilePath}", not "${resolvedSource}"`,
        );
      }
      selected.push(rec);
    }

    const currentSourceDigest = readCurrentFileDigest(resolvedSource);
    const baselineDigests = new Set(selected.map((c) => c.baselineDigest));
    const sharedStartingInputDigest =
      baselineDigests.size === 1 ? Array.from(baselineDigests)[0]! : null;

    const sourceBaselineDigest =
      sharedStartingInputDigest ?? selected[0]?.baselineDigest ?? currentSourceDigest ?? '';
    const routes: SideBySideRouteEntry[] = [
      {
        routeRole: 'source',
        label: opts.sourceLabel ?? path.basename(resolvedSource),
        filePath: resolvedSource,
        fileName: path.basename(resolvedSource),
        declaredPremise: opts.sourceDeclaredPremise
          ? sanitizeTrajectoryText(opts.sourceDeclaredPremise, 400)
          : null,
        inputVersionRef:
          opts.sourceInputVersionRef ??
          (sourceBaselineDigest ? `sha256:${sourceBaselineDigest.slice(0, 12)}` : 'unknown'),
        baselineDigest: sourceBaselineDigest,
        currentDigest: currentSourceDigest,
        missingOnDisk: currentSourceDigest === null,
        status: 'active',
      },
    ];

    for (const c of selected) {
      const liveDigest = readCurrentFileDigest(c.candidateFilePath);
      routes.push({
        routeRole: 'candidate',
        candidateId: c.candidateId,
        label: c.candidateFileName,
        filePath: c.candidateFilePath,
        fileName: c.candidateFileName,
        declaredPremise: c.declaredPremise,
        inputVersionRef: c.inputVersionRef,
        baselineDigest: c.baselineDigest,
        currentDigest: liveDigest,
        missingOnDisk: liveDigest === null,
        creator: c.creator,
        creatorIdentityStatus: c.creatorIdentityStatus,
        status: c.status,
        ...(c.rejectedReason ? { rejectedReason: c.rejectedReason } : {}),
        scopeNotice: FILE_CANDIDATE_SCOPE_NOTICE,
      });
    }

    return {
      sourceFilePath: resolvedSource,
      generatedAt: this.now(),
      sharedStartingInputDigest,
      honestDisclaimer: SIDE_BY_SIDE_HONEST_DISCLAIMER,
      scopeNotice: FILE_CANDIDATE_SCOPE_NOTICE,
      routes,
    };
  }

  /**
   * Archives a candidate with an optional rejection reason while keeping the record (and on-disk
   * file) retrievable for review or restoration.
   */
  archiveCandidate(candidateId: string, rejectedReason?: string): FileCandidateRecord {
    const existing = this.candidates.get(candidateId);
    if (!existing) {
      throw new FileCandidateError('CANDIDATE_NOT_FOUND', `Candidate "${candidateId}" not found`);
    }
    const cleanReason = sanitizeTrajectoryText(rejectedReason, 400) || undefined;
    const updated: FileCandidateRecord = {
      ...cloneCandidate(existing),
      status: 'archived',
      ...(cleanReason ? { rejectedReason: cleanReason } : {}),
      updatedAt: this.now(),
    };

    const nextCandidates = new Map(this.candidates);
    nextCandidates.set(candidateId, updated);
    this.commitCandidateState(nextCandidates, [...this.order]);
    return cloneCandidate(updated);
  }

  /** Restores an archived candidate back to `active` so eliminated options can be retrieved. */
  restoreCandidate(candidateId: string): FileCandidateRecord {
    const existing = this.candidates.get(candidateId);
    if (!existing) {
      throw new FileCandidateError('CANDIDATE_NOT_FOUND', `Candidate "${candidateId}" not found`);
    }
    const updated: FileCandidateRecord = {
      ...cloneCandidate(existing),
      status: 'active',
      updatedAt: this.now(),
    };
    const nextCandidates = new Map(this.candidates);
    nextCandidates.set(candidateId, updated);
    this.commitCandidateState(nextCandidates, [...this.order]);
    return cloneCandidate(updated);
  }

  markSuperseded(candidateId: string, reason?: string): FileCandidateRecord {
    const existing = this.candidates.get(candidateId);
    if (!existing) {
      throw new FileCandidateError('CANDIDATE_NOT_FOUND', `Candidate "${candidateId}" not found`);
    }
    const cleanReason = sanitizeTrajectoryText(reason, 400) || undefined;
    const updated: FileCandidateRecord = {
      ...cloneCandidate(existing),
      status: 'superseded',
      ...(cleanReason ? { rejectedReason: cleanReason } : {}),
      updatedAt: this.now(),
    };
    const nextCandidates = new Map(this.candidates);
    nextCandidates.set(candidateId, updated);
    this.commitCandidateState(nextCandidates, [...this.order]);
    return cloneCandidate(updated);
  }

  getCandidate(candidateId: string): FileCandidateRecord | null {
    const existing = this.candidates.get(candidateId);
    return existing ? cloneCandidate(existing) : null;
  }

  listCandidates(filter: ListFileCandidatesFilter = {}): FileCandidateRecord[] {
    const includeArchived = filter.includeArchived !== false;
    const resolvedSourceFilter = filter.sourceFilePath
      ? (() => {
          const abs = path.resolve(filter.sourceFilePath);
          try {
            return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
          } catch {
            return abs;
          }
        })()
      : null;

    const results: FileCandidateRecord[] = [];
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const rec = this.candidates.get(this.order[i]!);
      if (!rec) continue;
      if (!includeArchived && rec.status === 'archived' && filter.status !== 'archived') continue;
      if (filter.status && rec.status !== filter.status) continue;
      if (filter.branchId && rec.branchId !== filter.branchId) continue;
      if (filter.taskId && rec.taskId !== filter.taskId) continue;
      if (resolvedSourceFilter && path.resolve(rec.sourceFilePath) !== path.resolve(resolvedSourceFilter)) {
        continue;
      }
      results.push(cloneCandidate(rec));
    }
    return results;
  }
}
