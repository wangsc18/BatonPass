/**
 * Stage 6A · Host-Side Bounded Interactive Ask Queue (`BatonAskManager`).
 *
 * Powers bidirectional Guest->Host human-in-the-loop prompts (`bp.ask` / `bp.need_human`):
 * - Bounded queue (1 active + up to 4 queued, rejecting overflow immediately with `ASK_QUEUE_FULL`)
 *   to protect the host UI against Guest infinite-loop popup flooding.
 * - Strict sanitization of question/detail/options/agent identity and raster-only image previews
 *   (strictly `image/png | image/jpeg | image/webp` with base64 + magic-byte validation, NEVER SVG).
 * - Host-only `trustedUiNonce` required on `resolveAsk` to prevent spoofed/replayed resolutions.
 * - Fail-closed lifecycle: `cancelByGuestReqId` (on Guest Ctrl+C / UDS EOF), `cancelAll`, timeout,
 *   and `dispose` guarantee single-settlement Promises and zero leaked timers.
 */

import crypto from 'node:crypto';
import type {
  AgentSessionIdentity,
  BatonAskKind,
  BatonAskOption,
  BatonAskPreviewItem,
  BatonAskPreviewMimeType,
  BatonAskRequest,
  BatonAskResponse,
  BatonAskResponseStatus,
  BatonContextAnchor,
  VmHumanDelta,
} from '@batonpass/protocol';
import { sanitizeAgentSessionIdentity, sanitizeTrajectoryText } from './trajectory-store.js';

export const MAX_QUEUED_ASKS = 4;
export const MAX_ASK_HISTORY_ENTRIES = 32;
export const ASK_HISTORY_TTL_MS = 10 * 60 * 1_000; // 10 minutes
export const MAX_ASK_QUESTION_CHARS = 400;
export const MAX_ASK_DETAIL_CHARS = 1_200;
export const MAX_ASK_CUSTOM_TEXT_CHARS = 1_200;
export const MAX_ASK_OPTIONS = 8;
export const MAX_ASK_OPTION_LABEL_CHARS = 80;
export const MAX_ASK_OPTION_DESC_CHARS = 200;
export const MAX_ASK_PREVIEWS = 4;
export const MAX_ASK_PREVIEW_BASE64_CHARS = 350_000;
export const MIN_ASK_TIMEOUT_MS = 5_000;
export const MAX_ASK_TIMEOUT_MS = 600_000;
export const DEFAULT_CHOICE_ASK_TIMEOUT_MS = 300_000;
export const DEFAULT_NEED_HUMAN_TIMEOUT_MS = 600_000;

const ALLOWED_PREVIEW_MIMES = new Set<BatonAskPreviewMimeType>([
  'image/png',
  'image/jpeg',
  'image/webp',
]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export type BatonAskErrorCode =
  | 'ASK_QUEUE_FULL'
  | 'INVALID_ASK'
  | 'DUPLICATE_GUEST_REQ_ID'
  | 'ASK_NOT_FOUND'
  | 'INVALID_NONCE'
  | 'INVALID_OPTION'
  | 'DISPOSED';

export class BatonAskError extends Error {
  readonly code: BatonAskErrorCode;

  constructor(code: BatonAskErrorCode, message: string) {
    super(message);
    this.name = 'BatonAskError';
    this.code = code;
  }
}

export interface BatonAskManagerOptions {
  /** Max queued asks waiting behind the single active ask (`default 4`). */
  maxQueued?: number;
  /** Optional hook notified whenever active/queued state changes (e.g. to push host UI updates). */
  onChanged?: () => void;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Override minimum timeout clamp ONLY for fast unit tests (`default 5_000`). */
  minTimeoutMsForTest?: number;
}

export interface EnqueueBatonAskInput {
  guestReqId: string;
  kind?: BatonAskKind;
  question: string;
  detail?: string;
  options?: ReadonlyArray<string | Partial<BatonAskOption>>;
  allowCustomText?: boolean;
  previews?: ReadonlyArray<Partial<BatonAskPreviewItem>>;
  agent?: AgentSessionIdentity;
  /** Workspace branch/node/revision snapshot when the ask was submitted (Stage 6B P1-2). */
  originContext?: BatonContextAnchor;
  timeoutMs?: number;
}

export interface ResolveBatonAskDecision {
  trustedUiNonce: string;
  status: 'answered' | 'takeover' | 'declined';
  selectedOptionId?: string;
  customText?: string;
  delta?: VmHumanDelta | null;
  /** Live workspace branch/node/revision snapshot when resolved (auto-computes `contextChanged`). */
  resolvedContext?: BatonContextAnchor;
}

export type BatonAskStatusResult =
  | {
      askId: string;
      status: 'pending';
      kind: BatonAskKind;
      active: boolean;
      queuePosition: number;
      originContext?: BatonContextAnchor;
      createdAt: number;
      expiresAt: number;
    }
  | {
      askId: string;
      status: BatonAskResponseStatus;
      response: BatonAskResponse;
    }
  | {
      askId: string;
      status: 'not_found';
    };

export interface BatonAskPendingSummaryItem {
  askId: string;
  kind: BatonAskKind;
  question: string;
  agent?: AgentSessionIdentity;
  createdAt: number;
  expiresAt: number;
}

export interface BatonAskPendingSummary {
  active: BatonAskPendingSummaryItem | null;
  queuedCount: number;
  queued: BatonAskPendingSummaryItem[];
}

function hasValidRasterMagicBytes(mimeType: BatonAskPreviewMimeType, base64: string): boolean {
  // Decode only the first 16 base64 chars (12 bytes) to verify raster magic signature without full copy
  const headSlice = base64.slice(0, 16);
  if (headSlice.length < 4) return false;
  const padded = headSlice.padEnd(Math.ceil(headSlice.length / 4) * 4, '=');
  const bytes = Buffer.from(padded, 'base64');
  if (mimeType === 'image/png') {
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    );
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === 'image/webp') {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

export function sanitizeAskPreviewItem(
  raw: Partial<BatonAskPreviewItem> | null | undefined,
): BatonAskPreviewItem | null {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.mimeType !== 'string' || !ALLOWED_PREVIEW_MIMES.has(raw.mimeType as BatonAskPreviewMimeType)) {
    return null;
  }
  const mimeType = raw.mimeType as BatonAskPreviewMimeType;
  if (typeof raw.base64 !== 'string') return null;
  let cleaned = raw.base64.trim();
  const dataPrefix = `data:${mimeType};base64,`;
  if (cleaned.toLowerCase().startsWith(dataPrefix)) {
    cleaned = cleaned.slice(dataPrefix.length).trim();
  } else if (cleaned.startsWith('data:')) {
    // Reject mismatched data URI MIME type (e.g., SVG disguised under PNG mimeType)
    return null;
  }
  cleaned = cleaned.replace(/\s+/g, '');
  if (
    !cleaned ||
    cleaned.length > MAX_ASK_PREVIEW_BASE64_CHARS ||
    !BASE64_RE.test(cleaned) ||
    !hasValidRasterMagicBytes(mimeType, cleaned)
  ) {
    return null;
  }
  const label = sanitizeTrajectoryText(raw.label, 80) || undefined;
  return {
    ...(label ? { label } : {}),
    mimeType,
    base64: cleaned,
  };
}

function sanitizeAskOptions(
  rawOptions: ReadonlyArray<string | Partial<BatonAskOption>> | undefined,
): BatonAskOption[] {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) return [];
  const out: BatonAskOption[] = [];
  const usedIds = new Set<string>();

  for (const raw of rawOptions) {
    if (out.length >= MAX_ASK_OPTIONS) break;
    let rawId = '';
    let rawLabel = '';
    let rawDesc = '';
    if (typeof raw === 'string') {
      rawLabel = raw;
    } else if (raw && typeof raw === 'object') {
      rawId = typeof raw.id === 'string' ? raw.id : '';
      rawLabel = typeof raw.label === 'string' ? raw.label : '';
      rawDesc = typeof raw.description === 'string' ? raw.description : '';
    } else {
      continue;
    }

    const label = sanitizeTrajectoryText(rawLabel, MAX_ASK_OPTION_LABEL_CHARS);
    if (!label) continue;

    let id = sanitizeTrajectoryText(rawId, 48).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!id || usedIds.has(id)) {
      let seq = out.length + 1;
      while (usedIds.has(`opt_${seq}`)) seq += 1;
      id = `opt_${seq}`;
    }
    usedIds.add(id);

    const description = sanitizeTrajectoryText(rawDesc, MAX_ASK_OPTION_DESC_CHARS) || undefined;
    out.push({
      id,
      label,
      ...(description ? { description } : {}),
    });
  }
  return out;
}

export function sanitizeContextAnchor(
  raw: BatonContextAnchor | null | undefined,
): BatonContextAnchor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const branchId = sanitizeTrajectoryText(raw.branchId, 96);
  if (!branchId) return undefined;
  const anchorNodeId =
    raw.anchorNodeId === null || raw.anchorNodeId === undefined
      ? null
      : sanitizeTrajectoryText(raw.anchorNodeId, 96) || null;
  const workspaceRevision =
    typeof raw.workspaceRevision === 'number' &&
    Number.isFinite(raw.workspaceRevision) &&
    raw.workspaceRevision >= 0
      ? Math.floor(raw.workspaceRevision)
      : 0;
  const candidateDigest = sanitizeTrajectoryText(raw.candidateDigest, 128) || undefined;
  return {
    branchId,
    anchorNodeId,
    workspaceRevision,
    ...(candidateDigest ? { candidateDigest } : {}),
  };
}

function compareContextAnchors(
  origin: BatonContextAnchor | undefined,
  resolved: BatonContextAnchor | undefined,
): { contextChanged?: boolean; staleReason?: string } {
  if (!origin || !resolved) return {};
  const diffs: string[] = [];
  if (origin.branchId !== resolved.branchId) {
    diffs.push(`branch ${origin.branchId} -> ${resolved.branchId}`);
  }
  if ((origin.anchorNodeId ?? null) !== (resolved.anchorNodeId ?? null)) {
    diffs.push(`anchorNode ${origin.anchorNodeId ?? 'none'} -> ${resolved.anchorNodeId ?? 'none'}`);
  }
  if (origin.workspaceRevision !== resolved.workspaceRevision) {
    diffs.push(`workspaceRevision ${origin.workspaceRevision} -> ${resolved.workspaceRevision}`);
  }
  if (
    origin.candidateDigest !== undefined &&
    resolved.candidateDigest !== undefined &&
    origin.candidateDigest !== resolved.candidateDigest
  ) {
    diffs.push('candidateDigest changed');
  }
  if (diffs.length === 0) {
    return { contextChanged: false };
  }
  return {
    contextChanged: true,
    staleReason: `Context changed while awaiting answer (${diffs.join('; ')})`,
  };
}

function cloneAskRequest(ask: BatonAskRequest, includeNonce: boolean): BatonAskRequest {
  const out: BatonAskRequest = {
    askId: ask.askId,
    guestReqId: ask.guestReqId,
    kind: ask.kind,
    question: ask.question,
    ...(ask.detail ? { detail: ask.detail } : {}),
    options: ask.options.map((o) => ({ ...o })),
    allowCustomText: ask.allowCustomText,
    previews: ask.previews.map((p) => ({ ...p })),
    ...(ask.agent ? { agent: { ...ask.agent } } : {}),
    ...(ask.originContext ? { originContext: { ...ask.originContext } } : {}),
    timeoutMs: ask.timeoutMs,
    createdAt: ask.createdAt,
    expiresAt: ask.expiresAt,
  };
  if (includeNonce && ask.trustedUiNonce) {
    out.trustedUiNonce = ask.trustedUiNonce;
  }
  return out;
}

function cloneAskResponse(res: BatonAskResponse): BatonAskResponse {
  return {
    ...res,
    ...(res.originContext ? { originContext: { ...res.originContext } } : {}),
    ...(res.resolvedContext ? { resolvedContext: { ...res.resolvedContext } } : {}),
  };
}

function toPendingSummaryItem(ask: BatonAskRequest): BatonAskPendingSummaryItem {
  return {
    askId: ask.askId,
    kind: ask.kind,
    question: ask.question,
    ...(ask.agent ? { agent: { ...ask.agent } } : {}),
    createdAt: ask.createdAt,
    expiresAt: ask.expiresAt,
  };
}

interface InternalAskEntry {
  ask: BatonAskRequest;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  promise: Promise<BatonAskResponse>;
  resolve: (res: BatonAskResponse) => void;
}

interface CompletedAskRecord {
  askId: string;
  response: BatonAskResponse;
  settledAt: number;
}

export class BatonAskManager {
  private readonly maxQueued: number;
  private readonly onChanged?: () => void;
  private readonly now: () => number;
  private readonly minTimeoutMs: number;

  private active: InternalAskEntry | null = null;
  private readonly queue: InternalAskEntry[] = [];
  private readonly completedHistory = new Map<string, CompletedAskRecord>();
  private disposed = false;

  constructor(opts: BatonAskManagerOptions = {}) {
    this.maxQueued = Math.max(0, Math.min(16, Math.floor(opts.maxQueued ?? MAX_QUEUED_ASKS)));
    this.onChanged = opts.onChanged;
    this.now = opts.now ?? (() => Date.now());
    this.minTimeoutMs =
      typeof opts.minTimeoutMsForTest === 'number' &&
      Number.isFinite(opts.minTimeoutMsForTest) &&
      opts.minTimeoutMsForTest >= 10
        ? Math.min(MIN_ASK_TIMEOUT_MS, Math.floor(opts.minTimeoutMsForTest))
        : MIN_ASK_TIMEOUT_MS;
  }

  private hasGuestReqId(guestReqId: string): boolean {
    if (this.active && this.active.ask.guestReqId === guestReqId) return true;
    return this.queue.some((item) => item.ask.guestReqId === guestReqId);
  }

  private pruneCompletedHistory(): void {
    const cutoff = this.now() - ASK_HISTORY_TTL_MS;
    for (const [id, rec] of this.completedHistory.entries()) {
      if (rec.settledAt <= cutoff) {
        this.completedHistory.delete(id);
      }
    }
    while (this.completedHistory.size > MAX_ASK_HISTORY_ENTRIES) {
      const oldest = this.completedHistory.keys().next().value;
      if (oldest === undefined) break;
      this.completedHistory.delete(oldest);
    }
  }

  private recordCompletedHistory(response: BatonAskResponse): void {
    this.completedHistory.delete(response.askId);
    this.completedHistory.set(response.askId, {
      askId: response.askId,
      response: cloneAskResponse(response),
      settledAt: response.answeredAt || this.now(),
    });
    this.pruneCompletedHistory();
  }

  private settleEntry(entry: InternalAskEntry, response: BatonAskResponse): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const enriched: BatonAskResponse = {
      ...response,
      ...(entry.ask.originContext && !response.originContext
        ? { originContext: { ...entry.ask.originContext } }
        : {}),
    };
    this.recordCompletedHistory(enriched);
    entry.resolve(cloneAskResponse(enriched));
  }

  private promoteNextIfIdle(): void {
    while (this.active === null && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.settled) continue;
      const nowMs = this.now();
      if (next.ask.expiresAt <= nowMs) {
        this.settleEntry(next, {
          askId: next.ask.askId,
          status: 'timeout',
          answeredAt: nowMs,
        });
        continue;
      }
      this.active = next;
      break;
    }
  }

  private removeEntry(entry: InternalAskEntry): void {
    if (this.active === entry) {
      this.active = null;
      this.promoteNextIfIdle();
      return;
    }
    const idx = this.queue.indexOf(entry);
    if (idx !== -1) {
      this.queue.splice(idx, 1);
    }
  }

  /**
   * Enqueues a sanitized human ask (`choice` or `need_human`).
   * Rejects immediately with `BatonAskError('ASK_QUEUE_FULL')` when 1 active + `maxQueued` are already pending.
   */
  enqueueAsk(input: EnqueueBatonAskInput): {
    ask: BatonAskRequest;
    promise: Promise<BatonAskResponse>;
  } {
    if (this.disposed) {
      throw new BatonAskError('DISPOSED', 'BatonAskManager has been disposed');
    }

    const guestReqId = sanitizeTrajectoryText(input.guestReqId, 96);
    if (!guestReqId) {
      throw new BatonAskError('INVALID_ASK', 'Missing or invalid guestReqId');
    }
    if (this.hasGuestReqId(guestReqId)) {
      throw new BatonAskError(
        'DUPLICATE_GUEST_REQ_ID',
        `Duplicate in-flight ask for guestReqId "${guestReqId}"`,
      );
    }

    if (this.active !== null && this.queue.length >= this.maxQueued) {
      throw new BatonAskError(
        'ASK_QUEUE_FULL',
        `Ask queue is full (1 active + ${this.maxQueued} queued); wait for pending prompts to finish`,
      );
    }

    const kind: BatonAskKind = input.kind === 'need_human' ? 'need_human' : 'choice';
    const question = sanitizeTrajectoryText(input.question, MAX_ASK_QUESTION_CHARS);
    if (!question) {
      throw new BatonAskError('INVALID_ASK', 'Ask question must be non-empty');
    }
    const detail = sanitizeTrajectoryText(input.detail, MAX_ASK_DETAIL_CHARS) || undefined;
    const options = kind === 'need_human' ? [] : sanitizeAskOptions(input.options);
    const allowCustomText =
      kind === 'need_human'
        ? true
        : options.length === 0
          ? true
          : input.allowCustomText !== false;

    const previews: BatonAskPreviewItem[] = [];
    if (Array.isArray(input.previews)) {
      for (const rawPrev of input.previews) {
        if (previews.length >= MAX_ASK_PREVIEWS) break;
        const cleanPrev = sanitizeAskPreviewItem(rawPrev);
        if (cleanPrev) previews.push(cleanPrev);
      }
    }

    const defaultTimeout =
      kind === 'need_human' ? DEFAULT_NEED_HUMAN_TIMEOUT_MS : DEFAULT_CHOICE_ASK_TIMEOUT_MS;
    const requestedTimeout =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.floor(input.timeoutMs)
        : defaultTimeout;
    const timeoutMs = Math.max(this.minTimeoutMs, Math.min(MAX_ASK_TIMEOUT_MS, requestedTimeout));

    const createdAt = this.now();
    const expiresAt = createdAt + timeoutMs;
    const askId = `ask_${createdAt}_${crypto.randomBytes(4).toString('hex')}`;
    const trustedUiNonce = crypto.randomBytes(16).toString('hex');
    const agent = sanitizeAgentSessionIdentity(input.agent);
    const originContext = sanitizeContextAnchor(input.originContext);

    const ask: BatonAskRequest = {
      askId,
      guestReqId,
      kind,
      question,
      ...(detail ? { detail } : {}),
      options,
      allowCustomText,
      previews,
      ...(agent ? { agent } : {}),
      ...(originContext ? { originContext } : {}),
      timeoutMs,
      createdAt,
      expiresAt,
      trustedUiNonce,
    };

    let resolvePromise!: (res: BatonAskResponse) => void;
    const promise = new Promise<BatonAskResponse>((resolve) => {
      resolvePromise = resolve;
    });

    const entry: InternalAskEntry = {
      ask,
      settled: false,
      timer: null,
      promise,
      resolve: resolvePromise,
    };

    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      this.removeEntry(entry);
      this.settleEntry(entry, {
        askId: ask.askId,
        status: 'timeout',
        answeredAt: this.now(),
      });
      this.onChanged?.();
    }, timeoutMs);

    if (this.active === null) {
      this.active = entry;
    } else {
      this.queue.push(entry);
    }

    this.onChanged?.();
    return {
      ask: cloneAskRequest(ask, false),
      promise,
    };
  }

  /**
   * Resolves an active or queued ask from the trusted host UI after verifying `trustedUiNonce`.
   */
  resolveAsk(askId: string, decision: ResolveBatonAskDecision): BatonAskResponse {
    const entry =
      this.active && this.active.ask.askId === askId
        ? this.active
        : this.queue.find((q) => q.ask.askId === askId);

    if (!entry || entry.settled) {
      throw new BatonAskError('ASK_NOT_FOUND', `Ask "${askId}" is not active or pending`);
    }

    if (
      typeof decision.trustedUiNonce !== 'string' ||
      !entry.ask.trustedUiNonce ||
      decision.trustedUiNonce !== entry.ask.trustedUiNonce
    ) {
      throw new BatonAskError('INVALID_NONCE', `Invalid trustedUiNonce for ask "${askId}"`);
    }

    let selectedOptionId: string | undefined;
    let selectedOptionLabel: string | undefined;
    if (decision.selectedOptionId !== undefined && decision.selectedOptionId !== '') {
      const matched = entry.ask.options.find((o) => o.id === decision.selectedOptionId);
      if (!matched) {
        throw new BatonAskError(
          'INVALID_OPTION',
          `Unknown option "${decision.selectedOptionId}" for ask "${askId}"`,
        );
      }
      selectedOptionId = matched.id;
      selectedOptionLabel = matched.label;
    }

    const customText =
      typeof decision.customText === 'string' && decision.customText.trim().length > 0
        ? sanitizeTrajectoryText(decision.customText, MAX_ASK_CUSTOM_TEXT_CHARS)
        : undefined;
    const resolvedContext = sanitizeContextAnchor(decision.resolvedContext);
    const contextCheck = compareContextAnchors(entry.ask.originContext, resolvedContext);

    const response: BatonAskResponse = {
      askId: entry.ask.askId,
      status: decision.status,
      ...(selectedOptionId ? { selectedOptionId, selectedOptionLabel } : {}),
      ...(customText ? { customText } : {}),
      ...(decision.delta !== undefined ? { delta: decision.delta } : {}),
      ...(entry.ask.originContext ? { originContext: { ...entry.ask.originContext } } : {}),
      ...(resolvedContext ? { resolvedContext } : {}),
      ...(contextCheck.contextChanged !== undefined
        ? { contextChanged: contextCheck.contextChanged }
        : {}),
      ...(contextCheck.staleReason ? { staleReason: contextCheck.staleReason } : {}),
      answeredAt: this.now(),
    };

    this.removeEntry(entry);
    this.settleEntry(entry, response);
    this.onChanged?.();
    return cloneAskResponse(response);
  }

  /**
   * Cancels an active or queued ask by `askId` (supports non-blocking `bp.ask_cancel`),
   * promoting the next queued ask and recording the cancellation in the bounded receipt history.
   */
  cancelAskById(askId: string, _reason?: string): boolean {
    if (!askId) return false;
    const entry =
      this.active && this.active.ask.askId === askId
        ? this.active
        : this.queue.find((q) => q.ask.askId === askId);
    if (!entry || entry.settled) return false;

    this.removeEntry(entry);
    this.settleEntry(entry, {
      askId: entry.ask.askId,
      status: 'cancelled',
      answeredAt: this.now(),
    });
    this.onChanged?.();
    return true;
  }

  /**
   * Non-blocking status lookup for `bp.ask_status`: reports `'pending'` (with queue position &
   * `originContext`), settled receipt from the bounded 32-entry / 10-minute history cache,
   * or `'not_found'`.
   */
  getAskStatus(askId: string): BatonAskStatusResult {
    if (!askId) return { askId: '', status: 'not_found' };
    if (this.active && !this.active.settled && this.active.ask.askId === askId) {
      return {
        askId,
        status: 'pending',
        kind: this.active.ask.kind,
        active: true,
        queuePosition: 0,
        ...(this.active.ask.originContext
          ? { originContext: { ...this.active.ask.originContext } }
          : {}),
        createdAt: this.active.ask.createdAt,
        expiresAt: this.active.ask.expiresAt,
      };
    }
    const qIdx = this.queue.findIndex((q) => !q.settled && q.ask.askId === askId);
    if (qIdx !== -1) {
      const entry = this.queue[qIdx]!;
      return {
        askId,
        status: 'pending',
        kind: entry.ask.kind,
        active: false,
        queuePosition: qIdx + 1,
        ...(entry.ask.originContext ? { originContext: { ...entry.ask.originContext } } : {}),
        createdAt: entry.ask.createdAt,
        expiresAt: entry.ask.expiresAt,
      };
    }
    this.pruneCompletedHistory();
    const hist = this.completedHistory.get(askId);
    if (hist) {
      return {
        askId,
        status: hist.response.status,
        response: cloneAskResponse(hist.response),
      };
    }
    return { askId, status: 'not_found' };
  }

  /**
   * Awaits settlement of an existing `askId` up to `timeoutMs` or `abortSignal`, returning its
   * settled receipt or current `pending` / `not_found` status WITHOUT cancelling the underlying ask.
   */
  async waitForAsk(
    askId: string,
    timeoutMs = 30_000,
    abortSignal?: AbortSignal,
  ): Promise<BatonAskStatusResult> {
    const immediate = this.getAskStatus(askId);
    if (immediate.status !== 'pending') {
      return immediate;
    }
    const entry =
      this.active && this.active.ask.askId === askId
        ? this.active
        : this.queue.find((q) => q.ask.askId === askId);
    if (!entry || entry.settled) {
      return this.getAskStatus(askId);
    }
    if (abortSignal?.aborted) {
      return this.getAskStatus(askId);
    }

    const waitMs = Math.max(10, Math.min(MAX_ASK_TIMEOUT_MS, Math.floor(timeoutMs)));
    return await new Promise<BatonAskStatusResult>((resolve) => {
      let done = false;
      let waitTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (result: BatonAskStatusResult) => {
        if (done) return;
        done = true;
        if (waitTimer !== null) {
          clearTimeout(waitTimer);
          waitTimer = null;
        }
        if (abortSignal) {
          abortSignal.removeEventListener('abort', onAbort);
        }
        resolve(result);
      };

      const onAbort = () => finish(this.getAskStatus(askId));
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
      waitTimer = setTimeout(() => {
        finish(this.getAskStatus(askId));
      }, waitMs);

      void entry.promise.then((response) => {
        finish({
          askId: response.askId,
          status: response.status,
          response: cloneAskResponse(response),
        });
      });
    });
  }

  /**
   * Cancels an active or queued ask matching `guestReqId` (e.g. when `bp ask` disconnects or Ctrl+Cs).
   * Returns `true` if a matching ask was found and cancelled.
   */
  cancelByGuestReqId(guestReqId: string, _reason?: string): boolean {
    if (!guestReqId) return false;
    const entry =
      this.active && this.active.ask.guestReqId === guestReqId
        ? this.active
        : this.queue.find((q) => q.ask.guestReqId === guestReqId);
    if (!entry || entry.settled) return false;

    this.removeEntry(entry);
    this.settleEntry(entry, {
      askId: entry.ask.askId,
      status: 'cancelled',
      answeredAt: this.now(),
    });
    this.onChanged?.();
    return true;
  }

  /** Cancels active + all queued asks, clearing every timer and settling every Promise. */
  cancelAll(_reason?: string): number {
    const entries: InternalAskEntry[] = [];
    if (this.active) {
      entries.push(this.active);
      this.active = null;
    }
    while (this.queue.length > 0) {
      entries.push(this.queue.shift()!);
    }
    const ts = this.now();
    let count = 0;
    for (const entry of entries) {
      if (!entry.settled) {
        this.settleEntry(entry, {
          askId: entry.ask.askId,
          status: 'cancelled',
          answeredAt: ts,
        });
        count += 1;
      }
    }
    if (count > 0) {
      this.onChanged?.();
    }
    return count;
  }

  /** Returns the currently displayed ask WITH host-only `trustedUiNonce` (for trusted Electron UI only). */
  getActiveAsk(): BatonAskRequest | null {
    if (!this.active || this.active.settled) return null;
    return cloneAskRequest(this.active.ask, true);
  }

  /** Returns sanitized pending ask summary WITHOUT `trustedUiNonce` (safe for `bp.context` / status). */
  getPendingSummary(): BatonAskPendingSummary {
    return {
      active: this.active && !this.active.settled ? toPendingSummaryItem(this.active.ask) : null,
      queuedCount: this.queue.length,
      queued: this.queue.filter((q) => !q.settled).map((q) => toPendingSummaryItem(q.ask)),
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAll('disposed');
  }
}
