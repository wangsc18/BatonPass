/**
 * Stage 6A · Persistent Cross-Harness Agent Relay Store (`BatonRelayStore`)
 * + Stage 6B Adapter Registry Skeleton (`BatonRelayAdapterRegistry`).
 *
 * Security & durability invariants:
 * - Single-writer atomic `0o600` persistence (`O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmod(0o600)` +
 *   `fsync` + `rename` inside a verified `0o700` private directory; default `~/.batonpass/baton-relays.json`).
 * - Bounded store (`<= 2 MiB`, `<= 100` batons); fail-closed on symlinks, broad permissions, or corrupted JSON.
 * - Strict path sanitization: `BatonArtifactRef.guestPath` forbids host private user paths
 *   (`/Users/...`, `/home/...`, `/private/var/folders/...`, `C:\Users\...`), NUL/control chars,
 *   and `..` traversal; strips any accidental `hostPath`.
 * - Atomic single-winner `claimBaton` preventing concurrent double-claims, enforcing target matching
 *   unless explicitly overridden with `force: true`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentSessionIdentity,
  BatonArtifactRef,
  BatonHandoffPackage,
  BatonHandoffStatus,
  BatonRelayAdapterDescriptor,
  BatonRelaySummary,
  BatonRelayTarget,
  HumanDecisionRecord,
} from '@batonpass/protocol';
import { writeAllFdSync } from './fast-fs-client.js';
import { sanitizeHumanDecisionRecord } from './human-decisions.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';
import { sanitizeAgentSessionIdentity, sanitizeTrajectoryText } from './trajectory-store.js';

export const DEFAULT_BATON_RELAYS_PATH = path.join(DEFAULT_USER_STATE_DIR, 'baton-relays.json');
export const MAX_RELAY_STORE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_RELAY_BATONS = 100;
export const DEFAULT_BATON_TTL_MS = 24 * 60 * 60 * 1_000; // 24 hours
const MIN_BATON_TTL_MS = 60_000;
const MAX_BATON_TTL_MS = 7 * 24 * 60 * 60 * 1_000; // 7 days

const MAX_ARTIFACTS_PER_BATON = 24;
const MAX_LIST_ITEMS = 16;
const HOST_PRIVATE_PATH_RE =
  /(?:^|[\s"'`])(?:\/System\/Volumes\/Data)?\/Users\/|(?:^|[\s"'`])\/private\/var\/folders\/|(?:^|[\s"'`])\/home\/|[A-Za-z]:[\\/]Users[\\/]/i;

interface PersistedRelayFile {
  version: 1;
  batons: BatonHandoffPackage[];
}

export type BatonRelayErrorCode =
  | 'INVALID_STORE'
  | 'INVALID_BATON'
  | 'INVALID_GUEST_PATH'
  | 'RELAY_CAPACITY_EXCEEDED'
  | 'BATON_NOT_FOUND'
  | 'BATON_ALREADY_CLAIMED'
  | 'BATON_NOT_OPEN'
  | 'BATON_NOT_ACTIVE'
  | 'BATON_NOT_AWAITING_REVIEW'
  | 'BATON_TARGET_MISMATCH'
  | 'BATON_UNAUTHORIZED';

export class BatonRelayError extends Error {
  readonly code: BatonRelayErrorCode;

  constructor(code: BatonRelayErrorCode, message: string) {
    super(message);
    this.name = 'BatonRelayError';
    this.code = code;
  }
}

export interface BatonRelayStoreOptions {
  /** Override persistent `0o600` JSON store path (injectable for headless tests). */
  storePath?: string;
  /** Max stored batons (`default 100`, capped at `100`). */
  maxBatons?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface CreateBatonInput {
  taskGoal: string;
  handoffSummary: string;
  fromAgent: AgentSessionIdentity;
  branchId?: string;
  anchorNodeId?: string;
  target?: BatonRelayTarget;
  artifacts?: ReadonlyArray<string | Partial<BatonArtifactRef> & { hostPath?: unknown }>;
  humanDecisions?: readonly string[];
  /** First-class provenance-verified human decisions (strictly separated from `agentNotes`). */
  verifiedDecisions?: readonly HumanDecisionRecord[];
  /** System-observed edits (strictly separated from `verifiedDecisions`, M0-3). */
  observedDecisions?: readonly HumanDecisionRecord[];
  /** Conflicted, expired, or superseded decisions requiring attention (M0-3). */
  attentionDecisions?: readonly HumanDecisionRecord[];
  /** Agent-reported contextual notes (strictly separated from verified human decisions). */
  agentNotes?: readonly string[];
  constraints?: readonly string[];
  openQuestions?: readonly string[];
  acceptanceCriteria?: readonly string[];
  humanApprovalRequired?: boolean;
  ttlMs?: number;
}

export interface ListBatonsFilter {
  status?: BatonHandoffStatus;
  harness?: string;
  branchId?: string;
  limit?: number;
}

export interface ClaimBatonParams {
  batonId: string;
  agent: AgentSessionIdentity;
  force?: boolean;
}

export interface CompleteBatonParams {
  batonId: string;
  agent: AgentSessionIdentity;
  completionSummary: string;
  completionArtifacts?: ReadonlyArray<string | Partial<BatonArtifactRef> & { hostPath?: unknown }>;
}

export interface CancelBatonParams {
  batonId: string;
  agent?: AgentSessionIdentity;
  reason?: string;
  force?: boolean;
}

/**
 * Validates and sanitizes a guest artifact path (strictly refusing host private paths,
 * NUL/control characters, and `..` traversal; strips any unexpected `hostPath` property).
 */
export function sanitizeBatonGuestPath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new BatonRelayError('INVALID_GUEST_PATH', 'Artifact guestPath must be a string');
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new BatonRelayError(
      'INVALID_GUEST_PATH',
      'Artifact guestPath must not contain NUL or control characters',
    );
  }
  const trimmed = raw.trim().replaceAll('\\', '/');
  if (!trimmed || trimmed.length > 512) {
    throw new BatonRelayError(
      'INVALID_GUEST_PATH',
      'Artifact guestPath must be non-empty and <= 512 characters',
    );
  }
  if (HOST_PRIVATE_PATH_RE.test(trimmed)) {
    throw new BatonRelayError(
      'INVALID_GUEST_PATH',
      'Refusing host private user path inside relay artifact guestPath',
    );
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new BatonRelayError(
      'INVALID_GUEST_PATH',
      'Artifact guestPath must not contain parent-directory ("..") traversal',
    );
  }
  return trimmed;
}

export function sanitizeBatonArtifactRef(
  raw: string | (Partial<BatonArtifactRef> & { hostPath?: unknown }),
): BatonArtifactRef {
  if (typeof raw === 'string') {
    return { guestPath: sanitizeBatonGuestPath(raw) };
  }
  if (!raw || typeof raw !== 'object') {
    throw new BatonRelayError('INVALID_GUEST_PATH', 'Artifact entry must be a string or object');
  }
  // Explicitly construct allowlisted fields ONLY — any accidental `hostPath` is strictly stripped!
  const guestPath = sanitizeBatonGuestPath(raw.guestPath);
  const label = sanitizeTrajectoryText(raw.label, 120) || undefined;
  const kind =
    raw.kind === 'file' || raw.kind === 'directory' || raw.kind === 'note' ? raw.kind : undefined;
  return {
    guestPath,
    ...(label ? { label } : {}),
    ...(kind ? { kind } : {}),
  };
}

function sanitizeStringList(items: readonly string[] | undefined, maxLen = 240): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const out: string[] = [];
  for (const item of items) {
    if (out.length >= MAX_LIST_ITEMS) break;
    const clean = sanitizeTrajectoryText(item, maxLen);
    if (clean) out.push(clean);
  }
  return out;
}

function sanitizeRelayTarget(raw: BatonRelayTarget | undefined): BatonRelayTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const harness = sanitizeTrajectoryText(raw.harness, 60) || undefined;
  const role = sanitizeTrajectoryText(raw.role, 80) || undefined;
  const agentId = sanitizeTrajectoryText(raw.agentId, 80) || undefined;
  const model = sanitizeTrajectoryText(raw.model, 80) || undefined;
  if (!harness && !role && !agentId && !model) return undefined;
  return {
    ...(harness ? { harness } : {}),
    ...(role ? { role } : {}),
    ...(agentId ? { agentId } : {}),
    ...(model ? { model } : {}),
  };
}

function sanitizeVerifiedDecisionList(
  items: readonly HumanDecisionRecord[] | undefined,
): HumanDecisionRecord[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const out: HumanDecisionRecord[] = [];
  for (const item of items) {
    if (out.length >= MAX_LIST_ITEMS) break;
    const clean = sanitizeHumanDecisionRecord(item);
    if (clean) out.push(clean);
  }
  return out;
}

function cloneBaton(b: BatonHandoffPackage): BatonHandoffPackage {
  return {
    version: 1,
    batonId: b.batonId,
    status: b.status,
    taskGoal: b.taskGoal,
    handoffSummary: b.handoffSummary,
    ...(b.branchId ? { branchId: b.branchId } : {}),
    ...(b.anchorNodeId ? { anchorNodeId: b.anchorNodeId } : {}),
    fromAgent: { ...b.fromAgent },
    ...(b.target ? { target: { ...b.target } } : {}),
    ...(b.claimedBy ? { claimedBy: { ...b.claimedBy } } : {}),
    artifacts: b.artifacts.map((a) => ({ ...a })),
    humanDecisions: [...b.humanDecisions],
    ...(b.verifiedDecisions && b.verifiedDecisions.length > 0
      ? { verifiedDecisions: b.verifiedDecisions.map((d) => ({ ...d })) }
      : {}),
    ...(b.observedDecisions && b.observedDecisions.length > 0
      ? { observedDecisions: b.observedDecisions.map((d) => ({ ...d })) }
      : {}),
    ...(b.attentionDecisions && b.attentionDecisions.length > 0
      ? { attentionDecisions: b.attentionDecisions.map((d) => ({ ...d })) }
      : {}),
    ...(b.agentNotes && b.agentNotes.length > 0 ? { agentNotes: [...b.agentNotes] } : {}),
    constraints: [...b.constraints],
    openQuestions: [...b.openQuestions],
    acceptanceCriteria: [...b.acceptanceCriteria],
    ...(b.completionSummary ? { completionSummary: b.completionSummary } : {}),
    ...(b.completionArtifacts
      ? { completionArtifacts: b.completionArtifacts.map((a) => ({ ...a })) }
      : {}),
    ...(b.cancelReason ? { cancelReason: b.cancelReason } : {}),
    ...(b.humanApprovalRequired ? { humanApprovalRequired: true } : {}),
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
    ...(b.claimedAt !== undefined ? { claimedAt: b.claimedAt } : {}),
    ...(b.completedAt !== undefined ? { completedAt: b.completedAt } : {}),
    ...(b.cancelledAt !== undefined ? { cancelledAt: b.cancelledAt } : {}),
    ...(b.expiresAt !== undefined ? { expiresAt: b.expiresAt } : {}),
  };
}

function writeRelayStoreAtomic0600(storePath: string, data: PersistedRelayFile): void {
  const resolvedPath = path.resolve(storePath);
  const parentDir = ensurePrivateUserDir(path.dirname(resolvedPath));

  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new BatonRelayError(
        'INVALID_STORE',
        `Refusing unsafe relay store target (symlink or non-file): ${resolvedPath}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
  if (payload.length > MAX_RELAY_STORE_BYTES) {
    throw new BatonRelayError(
      'RELAY_CAPACITY_EXCEEDED',
      `Relay store serialized payload exceeds ${MAX_RELAY_STORE_BYTES} bytes`,
    );
  }

  const tmpPath = path.join(
    parentDir,
    `.baton-relays.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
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
}

function readRelayStoreStrict0600(storePath: string): PersistedRelayFile | null {
  const resolvedPath = path.resolve(storePath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new BatonRelayError(
      'INVALID_STORE',
      `Refusing unsafe relay store (symlink or non-file): ${resolvedPath}`,
    );
  }
  if (typeof process.getuid === 'function' && (lst.mode & 0o077) !== 0) {
    throw new BatonRelayError(
      'INVALID_STORE',
      `Relay store has overly broad permissions (0${(lst.mode & 0o777).toString(8)}); expected 0600`,
    );
  }

  const fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_RELAY_STORE_BYTES) {
      throw new BatonRelayError(
        'INVALID_STORE',
        `Relay store invalid or exceeds ${MAX_RELAY_STORE_BYTES} bytes`,
      );
    }
    const raw = fs.readFileSync(fd, 'utf8');
    let parsed: Partial<PersistedRelayFile>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedRelayFile>;
    } catch (parseErr) {
      throw new BatonRelayError(
        'INVALID_STORE',
        `Corrupted baton relay JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      );
    }

    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.batons)) {
      throw new BatonRelayError('INVALID_STORE', 'Relay store schema validation failed');
    }
    return parsed as PersistedRelayFile;
  } finally {
    fs.closeSync(fd);
  }
}

const VALID_STATUSES = new Set<BatonHandoffStatus>([
  'open',
  'claimed',
  'awaiting_human_review',
  'completed',
  'cancelled',
  'expired',
]);

export class BatonRelayStore {
  private readonly storePath: string;
  private readonly maxBatons: number;
  private readonly now: () => number;

  private readonly batons = new Map<string, BatonHandoffPackage>();
  private readonly order: string[] = [];

  constructor(opts: BatonRelayStoreOptions = {}) {
    this.storePath = path.resolve(opts.storePath ?? DEFAULT_BATON_RELAYS_PATH);
    this.maxBatons = Math.max(1, Math.min(MAX_RELAY_BATONS, Math.floor(opts.maxBatons ?? MAX_RELAY_BATONS)));
    this.now = opts.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const loaded = readRelayStoreStrict0600(this.storePath);
    if (!loaded) return;
    for (const raw of loaded.batons) {
      if (!raw || typeof raw !== 'object' || typeof raw.batonId !== 'string' || !raw.batonId) {
        continue;
      }
      if (!VALID_STATUSES.has(raw.status)) continue;
      const fromAgent = sanitizeAgentSessionIdentity(raw.fromAgent);
      if (!fromAgent) continue;

      const safeArtifacts: BatonArtifactRef[] = [];
      for (const a of raw.artifacts ?? []) {
        try {
          safeArtifacts.push(sanitizeBatonArtifactRef(a));
        } catch {}
      }
      let safeCompletionArtifacts: BatonArtifactRef[] | undefined;
      if (Array.isArray(raw.completionArtifacts)) {
        safeCompletionArtifacts = [];
        for (const a of raw.completionArtifacts) {
          try {
            safeCompletionArtifacts.push(sanitizeBatonArtifactRef(a));
          } catch {}
        }
      }

      const verifiedDecisions = sanitizeVerifiedDecisionList(raw.verifiedDecisions);
      const observedDecisions = sanitizeVerifiedDecisionList(raw.observedDecisions);
      const attentionDecisions = sanitizeVerifiedDecisionList(raw.attentionDecisions);
      const agentNotes = sanitizeStringList(raw.agentNotes);
      const clean: BatonHandoffPackage = {
        version: 1,
        batonId: sanitizeTrajectoryText(raw.batonId, 96),
        status: raw.status,
        taskGoal: sanitizeTrajectoryText(raw.taskGoal, 300) || 'Unnamed task',
        handoffSummary: sanitizeTrajectoryText(raw.handoffSummary, 2_000) || '',
        ...(raw.branchId ? { branchId: sanitizeTrajectoryText(raw.branchId, 96) } : {}),
        ...(raw.anchorNodeId ? { anchorNodeId: sanitizeTrajectoryText(raw.anchorNodeId, 96) } : {}),
        fromAgent,
        ...(raw.target ? { target: sanitizeRelayTarget(raw.target) } : {}),
        ...(raw.claimedBy && sanitizeAgentSessionIdentity(raw.claimedBy)
          ? { claimedBy: sanitizeAgentSessionIdentity(raw.claimedBy)! }
          : {}),
        artifacts: safeArtifacts,
        humanDecisions: sanitizeStringList(raw.humanDecisions),
        ...(verifiedDecisions.length > 0 ? { verifiedDecisions } : {}),
        ...(observedDecisions.length > 0 ? { observedDecisions } : {}),
        ...(attentionDecisions.length > 0 ? { attentionDecisions } : {}),
        ...(agentNotes.length > 0 ? { agentNotes } : {}),
        constraints: sanitizeStringList(raw.constraints),
        openQuestions: sanitizeStringList(raw.openQuestions),
        acceptanceCriteria: sanitizeStringList(raw.acceptanceCriteria),
        ...(raw.completionSummary
          ? { completionSummary: sanitizeTrajectoryText(raw.completionSummary, 2_000) }
          : {}),
        ...(safeCompletionArtifacts && safeCompletionArtifacts.length > 0
          ? { completionArtifacts: safeCompletionArtifacts }
          : {}),
        ...(raw.cancelReason
          ? { cancelReason: sanitizeTrajectoryText(raw.cancelReason, 400) }
          : {}),
        ...(raw.humanApprovalRequired ? { humanApprovalRequired: true } : {}),
        createdAt: Number(raw.createdAt) || 0,
        updatedAt: Number(raw.updatedAt) || 0,
        ...(typeof raw.claimedAt === 'number' ? { claimedAt: raw.claimedAt } : {}),
        ...(typeof raw.completedAt === 'number' ? { completedAt: raw.completedAt } : {}),
        ...(typeof raw.cancelledAt === 'number' ? { cancelledAt: raw.cancelledAt } : {}),
        ...(typeof raw.expiresAt === 'number' ? { expiresAt: raw.expiresAt } : {}),
      };
      this.batons.set(clean.batonId, clean);
      this.order.push(clean.batonId);
    }
  }

  /**
   * Copy-on-Write persist-first commit (Codex P1-4 / Appendix E):
   * writes and fsyncs the candidate state to disk BEFORE replacing in-memory maps so any I/O,
   * permission, or symlink error leaves in-memory state 100% untouched!
   */
  private commitCandidateState(
    nextBatons: Map<string, BatonHandoffPackage>,
    nextOrder: string[],
  ): void {
    const payload: PersistedRelayFile = {
      version: 1,
      batons: nextOrder
        .map((id) => nextBatons.get(id))
        .filter((b): b is BatonHandoffPackage => Boolean(b))
        .map(cloneBaton),
    };
    writeRelayStoreAtomic0600(this.storePath, payload);
    this.batons.clear();
    for (const [k, v] of nextBatons.entries()) {
      this.batons.set(k, v);
    }
    this.order.length = 0;
    this.order.push(...nextOrder);
  }

  getStorePath(): string {
    return this.storePath;
  }

  /** Marks any `'open'` or `'claimed'` batons whose `expiresAt <= now` as `'expired'` (CoW persist-first). */
  pruneExpired(): number {
    const ts = this.now();
    let expiredCount = 0;
    let nextBatons: Map<string, BatonHandoffPackage> | null = null;
    for (const id of this.order) {
      const baton = this.batons.get(id);
      if (!baton) continue;
      if (
        (baton.status === 'open' || baton.status === 'claimed') &&
        typeof baton.expiresAt === 'number' &&
        baton.expiresAt <= ts
      ) {
        if (!nextBatons) {
          nextBatons = new Map<string, BatonHandoffPackage>(this.batons);
        }
        const copy = cloneBaton(baton);
        copy.status = 'expired';
        copy.updatedAt = ts;
        nextBatons.set(id, copy);
        expiredCount += 1;
      }
    }
    if (nextBatons && expiredCount > 0) {
      this.commitCandidateState(nextBatons, [...this.order]);
    }
    return expiredCount;
  }

  private evictOldestTerminalInCandidate(
    nextBatons: Map<string, BatonHandoffPackage>,
    nextOrder: string[],
  ): void {
    while (nextOrder.length >= this.maxBatons) {
      const idx = nextOrder.findIndex((id) => {
        const b = nextBatons.get(id);
        return b && (b.status === 'expired' || b.status === 'completed' || b.status === 'cancelled');
      });
      if (idx === -1) {
        throw new BatonRelayError(
          'RELAY_CAPACITY_EXCEEDED',
          `Relay store reached capacity (${this.maxBatons} active batons); complete or cancel existing batons first`,
        );
      }
      const [evictedId] = nextOrder.splice(idx, 1);
      if (evictedId) nextBatons.delete(evictedId);
    }
  }

  createBaton(input: CreateBatonInput): BatonHandoffPackage {
    this.pruneExpired();
    const fromAgent = sanitizeAgentSessionIdentity(input.fromAgent);
    if (!fromAgent) {
      throw new BatonRelayError(
        'INVALID_BATON',
        'fromAgent with non-empty agentId and harness is required',
      );
    }
    const taskGoal = sanitizeTrajectoryText(input.taskGoal, 300);
    if (!taskGoal) {
      throw new BatonRelayError('INVALID_BATON', 'taskGoal must be non-empty');
    }
    const handoffSummary = sanitizeTrajectoryText(input.handoffSummary, 2_000);
    if (!handoffSummary) {
      throw new BatonRelayError('INVALID_BATON', 'handoffSummary must be non-empty');
    }

    const artifacts: BatonArtifactRef[] = [];
    if (Array.isArray(input.artifacts)) {
      for (const rawArt of input.artifacts.slice(0, MAX_ARTIFACTS_PER_BATON)) {
        artifacts.push(sanitizeBatonArtifactRef(rawArt));
      }
    }

    const nextBatons = new Map<string, BatonHandoffPackage>(this.batons);
    const nextOrder = [...this.order];
    this.evictOldestTerminalInCandidate(nextBatons, nextOrder);

    const ts = this.now();
    const requestedTtl =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs)
        ? Math.floor(input.ttlMs)
        : DEFAULT_BATON_TTL_MS;
    const ttlMs = Math.max(MIN_BATON_TTL_MS, Math.min(MAX_BATON_TTL_MS, requestedTtl));

    const batonId = `baton_${ts}_${crypto.randomBytes(4).toString('hex')}`;
    const target = sanitizeRelayTarget(input.target);
    const branchId = sanitizeTrajectoryText(input.branchId, 96) || undefined;
    const anchorNodeId = sanitizeTrajectoryText(input.anchorNodeId, 96) || undefined;
    const verifiedDecisions = sanitizeVerifiedDecisionList(input.verifiedDecisions);
    const observedDecisions = sanitizeVerifiedDecisionList(input.observedDecisions);
    const attentionDecisions = sanitizeVerifiedDecisionList(input.attentionDecisions);
    const agentNotes = sanitizeStringList(input.agentNotes);

    const pkg: BatonHandoffPackage = {
      version: 1,
      batonId,
      status: 'open',
      taskGoal,
      handoffSummary,
      ...(branchId ? { branchId } : {}),
      ...(anchorNodeId ? { anchorNodeId } : {}),
      fromAgent,
      ...(target ? { target } : {}),
      artifacts,
      humanDecisions: sanitizeStringList(input.humanDecisions),
      ...(verifiedDecisions.length > 0 ? { verifiedDecisions } : {}),
      ...(observedDecisions.length > 0 ? { observedDecisions } : {}),
      ...(attentionDecisions.length > 0 ? { attentionDecisions } : {}),
      ...(agentNotes.length > 0 ? { agentNotes } : {}),
      constraints: sanitizeStringList(input.constraints),
      openQuestions: sanitizeStringList(input.openQuestions),
      acceptanceCriteria: sanitizeStringList(input.acceptanceCriteria),
      ...(input.humanApprovalRequired ? { humanApprovalRequired: true } : {}),
      createdAt: ts,
      updatedAt: ts,
      expiresAt: ts + ttlMs,
    };

    nextBatons.set(batonId, pkg);
    nextOrder.push(batonId);
    this.commitCandidateState(nextBatons, nextOrder);
    return cloneBaton(pkg);
  }

  getBaton(batonId: string): BatonHandoffPackage | null {
    this.pruneExpired();
    const b = this.batons.get(batonId);
    return b ? cloneBaton(b) : null;
  }

  listBatons(filter?: ListBatonsFilter): BatonHandoffPackage[] {
    this.pruneExpired();
    const items: BatonHandoffPackage[] = [];
    const targetHarness = filter?.harness?.trim().toLowerCase();
    const targetBranch = filter?.branchId?.trim();

    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const b = this.batons.get(this.order[i]!);
      if (!b) continue;
      if (filter?.status && b.status !== filter.status) continue;
      if (targetBranch && b.branchId !== targetBranch) continue;
      if (targetHarness) {
        const matchesHarness =
          b.target?.harness?.toLowerCase() === targetHarness ||
          b.fromAgent.harness.toLowerCase() === targetHarness ||
          b.claimedBy?.harness.toLowerCase() === targetHarness ||
          (!b.target?.harness && b.status === 'open');
        if (!matchesHarness) continue;
      }
      items.push(cloneBaton(b));
      if (filter?.limit && filter.limit > 0 && items.length >= filter.limit) break;
    }
    return items;
  }

  /**
   * Atomically claims an `'open'` baton (strictly single-winner: rejects already claimed,
   * completed, cancelled, or expired batons, and verifies `target.agentId` / `target.harness`
   * unless `force: true`).
   */
  claimBaton(params: ClaimBatonParams): BatonHandoffPackage {
    this.pruneExpired();
    const cleanAgent = sanitizeAgentSessionIdentity(params.agent);
    if (!cleanAgent) {
      throw new BatonRelayError(
        'INVALID_BATON',
        'Claiming agent must specify non-empty agentId and harness',
      );
    }

    const baton = this.batons.get(params.batonId);
    if (!baton) {
      throw new BatonRelayError('BATON_NOT_FOUND', `Baton "${params.batonId}" not found`);
    }
    if (baton.status === 'claimed') {
      throw new BatonRelayError(
        'BATON_ALREADY_CLAIMED',
        `Baton "${params.batonId}" was already claimed by "${baton.claimedBy?.agentId ?? 'unknown'}"`,
      );
    }
    if (baton.status !== 'open') {
      throw new BatonRelayError(
        'BATON_NOT_OPEN',
        `Baton "${params.batonId}" cannot be claimed because its status is "${baton.status}"`,
      );
    }

    if (!params.force && baton.target) {
      if (baton.target.agentId && baton.target.agentId !== cleanAgent.agentId) {
        throw new BatonRelayError(
          'BATON_TARGET_MISMATCH',
          `Baton "${params.batonId}" targets agent "${baton.target.agentId}", not "${cleanAgent.agentId}" (pass force=true to override)`,
        );
      }
      if (
        baton.target.harness &&
        baton.target.harness.toLowerCase() !== cleanAgent.harness.toLowerCase()
      ) {
        throw new BatonRelayError(
          'BATON_TARGET_MISMATCH',
          `Baton "${params.batonId}" targets harness "${baton.target.harness}", not "${cleanAgent.harness}" (pass force=true to override)`,
        );
      }
    }

    const ts = this.now();
    const updated = cloneBaton(baton);
    updated.status = 'claimed';
    updated.claimedBy = cleanAgent;
    updated.claimedAt = ts;
    updated.updatedAt = ts;
    const nextBatons = new Map<string, BatonHandoffPackage>(this.batons);
    nextBatons.set(updated.batonId, updated);
    this.commitCandidateState(nextBatons, [...this.order]);
    return cloneBaton(updated);
  }

  /**
   * Marks a baton completed (or `'awaiting_human_review'` when `humanApprovalRequired === true`!)
   * after verifying the caller is either the claimer or the original creator.
   * Uses Copy-on-Write persist-first so any write error leaves memory untouched.
   */
  completeBaton(params: CompleteBatonParams): BatonHandoffPackage {
    this.pruneExpired();
    const cleanAgent = sanitizeAgentSessionIdentity(params.agent);
    if (!cleanAgent) {
      throw new BatonRelayError(
        'INVALID_BATON',
        'Completing agent must specify non-empty agentId and harness',
      );
    }
    const completionSummary = sanitizeTrajectoryText(params.completionSummary, 2_000);
    if (!completionSummary) {
      throw new BatonRelayError('INVALID_BATON', 'completionSummary must be non-empty');
    }

    const baton = this.batons.get(params.batonId);
    if (!baton) {
      throw new BatonRelayError('BATON_NOT_FOUND', `Baton "${params.batonId}" not found`);
    }
    if (baton.status !== 'claimed' && baton.status !== 'open') {
      throw new BatonRelayError(
        'BATON_NOT_ACTIVE',
        `Baton "${params.batonId}" cannot be completed in status "${baton.status}"`,
      );
    }

    const isCreator = baton.fromAgent.agentId === cleanAgent.agentId;
    const isClaimer = baton.claimedBy?.agentId === cleanAgent.agentId;
    if (baton.status === 'claimed' ? !isClaimer && !isCreator : !isCreator) {
      throw new BatonRelayError(
        'BATON_UNAUTHORIZED',
        `Agent "${cleanAgent.agentId}" is neither the claimer nor creator of baton "${params.batonId}"`,
      );
    }

    const completionArtifacts: BatonArtifactRef[] = [];
    if (Array.isArray(params.completionArtifacts)) {
      for (const rawArt of params.completionArtifacts.slice(0, MAX_ARTIFACTS_PER_BATON)) {
        completionArtifacts.push(sanitizeBatonArtifactRef(rawArt));
      }
    }

    const ts = this.now();
    const updated = cloneBaton(baton);
    updated.completionSummary = completionSummary;
    if (completionArtifacts.length > 0) {
      updated.completionArtifacts = completionArtifacts;
    }
    // Codex P1-4: when `humanApprovalRequired === true`, Agents NEVER mark directly `'completed'`!
    if (updated.humanApprovalRequired) {
      updated.status = 'awaiting_human_review';
    } else {
      updated.status = 'completed';
      updated.completedAt = ts;
    }
    updated.updatedAt = ts;

    const nextBatons = new Map<string, BatonHandoffPackage>(this.batons);
    nextBatons.set(updated.batonId, updated);
    this.commitCandidateState(nextBatons, [...this.order]);
    return cloneBaton(updated);
  }

  /**
   * Host-human-only approval closing an `'awaiting_human_review'` baton -> `'completed'`.
   * NEVER expose this method to Guest Agents.
   */
  approveBatonReview(batonId: string, note?: string): BatonHandoffPackage {
    this.pruneExpired();
    const baton = this.batons.get(batonId);
    if (!baton) {
      throw new BatonRelayError('BATON_NOT_FOUND', `Baton "${batonId}" not found`);
    }
    if (baton.status !== 'awaiting_human_review') {
      throw new BatonRelayError(
        'BATON_NOT_AWAITING_REVIEW',
        `Baton "${batonId}" is in status "${baton.status}", not "awaiting_human_review"`,
      );
    }
    const ts = this.now();
    const updated = cloneBaton(baton);
    updated.status = 'completed';
    updated.completedAt = ts;
    updated.updatedAt = ts;
    const cleanNote = sanitizeTrajectoryText(note, 240);
    if (cleanNote && updated.humanDecisions.length < MAX_LIST_ITEMS) {
      updated.humanDecisions = [...updated.humanDecisions, cleanNote];
    }

    const nextBatons = new Map<string, BatonHandoffPackage>(this.batons);
    nextBatons.set(updated.batonId, updated);
    this.commitCandidateState(nextBatons, [...this.order]);
    return cloneBaton(updated);
  }

  /**
   * Cancels an `'open'`, `'claimed'`, or `'awaiting_human_review'` baton (verifying creator/claimer unless `force: true` from host).
   */
  cancelBaton(params: CancelBatonParams): BatonHandoffPackage {
    this.pruneExpired();
    const baton = this.batons.get(params.batonId);
    if (!baton) {
      throw new BatonRelayError('BATON_NOT_FOUND', `Baton "${params.batonId}" not found`);
    }
    if (
      baton.status !== 'open' &&
      baton.status !== 'claimed' &&
      baton.status !== 'awaiting_human_review'
    ) {
      throw new BatonRelayError(
        'BATON_NOT_ACTIVE',
        `Baton "${params.batonId}" cannot be cancelled in status "${baton.status}"`,
      );
    }

    if (!params.force) {
      const cleanAgent = sanitizeAgentSessionIdentity(params.agent);
      if (!cleanAgent) {
        throw new BatonRelayError(
          'BATON_UNAUTHORIZED',
          'Cancelling agent identity is required unless force=true',
        );
      }
      const isCreator = baton.fromAgent.agentId === cleanAgent.agentId;
      const isClaimer = baton.claimedBy?.agentId === cleanAgent.agentId;
      if (!isCreator && !isClaimer) {
        throw new BatonRelayError(
          'BATON_UNAUTHORIZED',
          `Agent "${cleanAgent.agentId}" is not authorized to cancel baton "${params.batonId}"`,
        );
      }
    }

    const ts = this.now();
    const updated = cloneBaton(baton);
    updated.status = 'cancelled';
    const cleanReason = sanitizeTrajectoryText(params.reason, 400);
    if (cleanReason) updated.cancelReason = cleanReason;
    updated.cancelledAt = ts;
    updated.updatedAt = ts;

    const nextBatons = new Map<string, BatonHandoffPackage>(this.batons);
    nextBatons.set(updated.batonId, updated);
    this.commitCandidateState(nextBatons, [...this.order]);
    return cloneBaton(updated);
  }

  getSummary(): BatonRelaySummary {
    this.pruneExpired();
    let openCount = 0;
    let claimedCount = 0;
    let awaitingReviewCount = 0;
    let completedCount = 0;
    let cancelledCount = 0;
    let expiredCount = 0;
    const openBatons: BatonHandoffPackage[] = [];
    const claimedBatons: BatonHandoffPackage[] = [];
    const awaitingReviewBatons: BatonHandoffPackage[] = [];

    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const b = this.batons.get(this.order[i]!);
      if (!b) continue;
      switch (b.status) {
        case 'open':
          openCount += 1;
          openBatons.push(cloneBaton(b));
          break;
        case 'claimed':
          claimedCount += 1;
          claimedBatons.push(cloneBaton(b));
          break;
        case 'awaiting_human_review':
          awaitingReviewCount += 1;
          awaitingReviewBatons.push(cloneBaton(b));
          break;
        case 'completed':
          completedCount += 1;
          break;
        case 'cancelled':
          cancelledCount += 1;
          break;
        case 'expired':
          expiredCount += 1;
          break;
      }
    }

    return {
      total:
        openCount +
        claimedCount +
        awaitingReviewCount +
        completedCount +
        cancelledCount +
        expiredCount,
      openCount,
      claimedCount,
      awaitingReviewCount,
      completedCount,
      cancelledCount,
      expiredCount,
      openBatons,
      claimedBatons,
      awaitingReviewBatons,
    };
  }
}

/**
 * Reserved minimal Stage 6B skeleton registry for cross-harness relay adapters
 * (zero side effects by default; lets Stage 6B plug in CLI/MCP launchers cleanly).
 */
export class BatonRelayAdapterRegistry {
  private readonly adapters = new Map<string, BatonRelayAdapterDescriptor>();

  register(descriptor: BatonRelayAdapterDescriptor): BatonRelayAdapterDescriptor {
    const adapterId = sanitizeTrajectoryText(descriptor.adapterId, 80);
    const harness = sanitizeTrajectoryText(descriptor.harness, 60);
    const displayName = sanitizeTrajectoryText(descriptor.displayName, 100);
    if (!adapterId || !harness || !displayName) {
      throw new BatonRelayError(
        'INVALID_BATON',
        'Adapter descriptor requires non-empty adapterId, harness, and displayName',
      );
    }
    const clean: BatonRelayAdapterDescriptor = {
      adapterId,
      harness,
      displayName,
      capabilities: [...new Set(descriptor.capabilities)],
      ...(descriptor.defaultCommand
        ? { defaultCommand: sanitizeTrajectoryText(descriptor.defaultCommand, 160) }
        : {}),
      ...(descriptor.notes ? { notes: sanitizeTrajectoryText(descriptor.notes, 240) } : {}),
    };
    this.adapters.set(adapterId, clean);
    return { ...clean, capabilities: [...clean.capabilities] };
  }

  unregister(adapterId: string): boolean {
    return this.adapters.delete(adapterId);
  }

  list(): BatonRelayAdapterDescriptor[] {
    return [...this.adapters.values()].map((d) => ({
      ...d,
      capabilities: [...d.capabilities],
    }));
  }

  findByHarness(harness: string): BatonRelayAdapterDescriptor[] {
    const needle = harness.trim().toLowerCase();
    if (!needle) return [];
    return this.list().filter((d) => d.harness.toLowerCase() === needle);
  }
}
