import crypto from 'node:crypto';
import path from 'node:path';
import type {
  AgentSessionIdentity,
  ApprovalTransaction,
  BatonRelaySummary,
  BpContextActiveMergeSlot,
  BpContextExplorationSlotItem,
  BpContextExplorationSummary,
  BpContextPayload,
  FloorSnapshot,
  FolderChangeWatchItem,
  HumanDecisionRecord,
  ProcessTreeNode,
  SharedFolderGrant,
  VmActAction,
  VmActParams,
  VmActResult,
  VmAgentErrorCode,
  VmAgentStatusResult,
  VmAppInfo,
  VmAxNode,
  VmBounds,
  VmCoEditDiffEvent,
  VmCoEditLockItem,
  VmCommandRiskAssessment,
  VmDisplaySize,
  VmExecParams,
  VmExecResult,
  VmFloorAckDeltaParams,
  VmFloorAckDeltaResult,
  VmFocusedElementSummary,
  VmFolderChangePublicItem,
  VmGuestPermissions,
  VmGuiClickProbe,
  VmGuiRiskAssessment,
  VmHumanDelta,
  VmLifecycleState,
  VmLiveActionPhase,
  VmLiveActionState,
  VmMembraneDropItem,
  VmMembraneState,
  VmNormalizedRect,
  VmObserveChannel,
  VmObserveParams,
  VmObserveResult,
  VmRecordedStep,
  VmRewindDirective,
  VmScreenshotInfo,
  VmSharedFolderPublicView,
  VmSpatialDirective,
  VmSpatialFence,
  VmSpatialFenceKind,
  VmSpatialGeofenceDecision,
  VmSpatialRegionControl,
  VmTextChangeItem,
  VmTextSnapshotItem,
  VmTimelineCheckpoint,
  VmTimelineSummary,
  VmTrajectoryRecordingStatus,
  VmWindowInfo,
} from '@batonpass/protocol';
import {
  ApprovalManager,
  BatonPassIpcErrorResponse,
  canonicalizeJson,
  detectCoEditCommandConflict,
  FloorArbiter,
  MEMBRANE_INBOX_GUEST_ROOT,
  MEMBRANE_INBOX_MOUNT_NAME,
  sanitizeAgentSessionIdentity,
  TrajectoryStore,
  type HoldReleaseOutcome,
  type RawGuestTrajectoryEvent,
  type RecentAgentActionWindowEntry,
  type RecordCheckpointInput,
  type SetPendingRewindInput,
} from '@batonpass/core';
import {
  assessVmCommandRisk,
  assessVmGuiClickRisk,
  evaluateVmSpatialGeofence,
} from '@batonpass/policy';

export const VM_MACOS_SEAT_ID = 'vm_macos';
export const VM_EXEC_POLICY_VERSION = 'vm-command-policy-v1';
export const VM_GUI_CLICK_POLICY_VERSION = 'vm-gui-policy-v1';
export const VM_GUEST_SHARED_ROOT = '/Volumes/My Shared Files';

const DEFAULT_HOLD_TIMEOUT_MS = 60_000;
const DEFAULT_HOVER_BRAKE_TIMEOUT_MS = 15_000;
const DEFAULT_GHOST_PREVIEW_MS = 200;
const MAX_TEXT_DIFF_ITEMS = 12;
const MAX_PINNED_EDITS = 16;
const MIN_EXEC_TIMEOUT_MS = 1_000;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const DEFAULT_EXEC_TIMEOUT_MS = 20_000;
const MAX_WAIT_ACTION_MS = 10_000;
const MAX_TYPE_CHARS = 4_096;
const MAX_COMMAND_CHARS = 8_192;
const MAX_STDIO_BYTES = 64 * 1024;
const MIN_MAX_WIDTH = 320;
const MAX_MAX_WIDTH = 1920;
const DEFAULT_MAX_WIDTH = 1280;
const MAX_IDEMPOTENCY_ENTRIES = 1_000;
const MAX_ACTIVITY_ITEMS = 4;
const MAX_OVERLAY_TEXT_CHARS = 120;
const MAX_SPATIAL_FENCES = 8;
const MAX_SPATIAL_DIRECTIVES = 6;
const MAX_SPATIAL_INSTRUCTION_CHARS = 200;
const MAX_SPATIAL_LABEL_CHARS = 60;
const MAX_REGION_CONTROLS = 24;
const MAX_MEMBRANE_DROPS = 12;
const MAX_COEDIT_DIFFS = 12;

const VALID_OBSERVE_CHANNELS = new Set<VmObserveChannel>([
  'screenshot',
  'windows',
  'ax',
  'apps',
  'focused',
]);

export type VmAgentOverlayKind =
  | 'click'
  | 'double_click'
  | 'move'
  | 'drag'
  | 'scroll'
  | 'type'
  | 'hotkey'
  | 'open_app'
  | 'exec'
  | 'observe'
  | 'hold'
  | 'clear';

export type VmAgentOverlayActivityStatus = 'done' | 'active' | 'hold' | 'error';

export interface VmAgentOverlayActivityItem {
  status: VmAgentOverlayActivityStatus;
  text: string;
}

export interface VmAgentOverlayTargetRect {
  nx: number;
  ny: number;
  nw: number;
  nh: number;
}

export type VmOverlayActionPhase = 'preview' | 'dispatched' | 'observed' | 'interrupted';

export interface VmAgentOverlayPayload {
  visible: boolean;
  clear?: boolean;
  nx?: number;
  ny?: number;
  fromNx?: number;
  fromNy?: number;
  pulse?: boolean;
  doublePulse?: boolean;
  preview?: boolean;
  hoverBrake?: boolean;
  spotlight?: boolean;
  targetRect?: VmAgentOverlayTargetRect;
  kind?: VmAgentOverlayKind;
  actionPhase?: VmOverlayActionPhase;
  badge?: string;
  activity?: VmAgentOverlayActivityItem[];
}

export interface VmSpatialOverlayPayload {
  fences: Array<{
    id: string;
    kind: VmSpatialFenceKind;
    rect: VmNormalizedRect;
    label?: string;
  }>;
  directives: Array<{
    id: string;
    rect: VmNormalizedRect;
    instruction: string;
    status: 'pending' | 'acknowledged';
  }>;
  flashBlocked?: {
    nx: number;
    ny: number;
    reason: string;
  };
}

export type VmSpatialGeofenceEvaluator = (
  action: VmActAction,
  fences: readonly VmSpatialFence[],
  displaySize: VmDisplaySize | undefined,
) => VmSpatialGeofenceDecision;

export type VmGuestRpcCaller = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
) => Promise<Record<string, unknown>>;

export type VmCommandRiskEvaluator = (
  command: string,
  cwd?: string,
) => VmCommandRiskAssessment;

export type VmGuiClickRiskEvaluator = (
  probe: VmGuiClickProbe,
) => VmGuiRiskAssessment;

export interface VmAgentControllerOptions {
  principalId?: string;
  holdTimeoutMs?: number;
  hoverBrakeTimeoutMs?: number;
  ghostPreviewMs?: number;
  getVmState: () => VmLifecycleState;
  getEnabledFolders: () => SharedFolderGrant[];
  getFolderChanges: () => FolderChangeWatchItem[];
  callGuest: VmGuestRpcCaller;
  assessCommandRisk?: VmCommandRiskEvaluator;
  assessGuiClickRisk?: VmGuiClickRiskEvaluator;
  evaluateSpatialGeofence?: VmSpatialGeofenceEvaluator;
  onHoldCreated?: (tx: ApprovalTransaction, trustedUiNonce: string) => void;
  onHoldResolved?: (tx: ApprovalTransaction) => void;
  onCancelPendingHolds?: () => void;
  onOverlayEvent?: (payload: VmAgentOverlayPayload) => void;
  onSpatialStateChange?: (payload: VmSpatialOverlayPayload) => void;
  onAgentExecStateChange?: (active: boolean) => void;
  onAckCoEditDiffs?: (ids: string[]) => void;
  onAgentMilestone?: (label: string) => void;
  onStateChange?: () => void;
}

interface VmIdemEntry<T> {
  status: 'in_flight' | 'completed';
  payloadHash: string;
  result?: T;
  createdAt: number;
}

/**
 * Per-(principal, seat, idempotencyKey) atomic deduplication store for `vm.act` & `vm.exec`.
 */
class VmIdempotencyStore<T extends { replayedFromCache?: boolean }> {
  private readonly entries = new Map<string, VmIdemEntry<T>>();

  private makeKey(
    principalId: string,
    seatId: string,
    seatInstanceId: string,
    idempotencyKey: string,
  ): string {
    return `${principalId}\0${seatId}\0${seatInstanceId}\0${idempotencyKey}`;
  }

  clear(): void {
    this.entries.clear();
  }

  private hashPayload(payload: unknown): string {
    return crypto.createHash('sha256').update(canonicalizeJson(payload)).digest('hex');
  }

  reserveInFlight(
    principalId: string,
    seatId: string,
    seatInstanceId: string,
    idempotencyKey: string,
    payload: unknown,
  ):
    | { kind: 'reserved'; payloadHash: string }
    | { kind: 'in_flight'; message: string }
    | { kind: 'replay'; result: T }
    | { kind: 'conflict'; message: string } {
    const key = this.makeKey(principalId, seatId, seatInstanceId, idempotencyKey);
    const payloadHash = this.hashPayload(payload);
    const existing = this.entries.get(key);
    if (!existing) {
      this.entries.set(key, {
        status: 'in_flight',
        payloadHash,
        createdAt: Date.now(),
      });
      this.pruneIfNeeded();
      return { kind: 'reserved', payloadHash };
    }
    if (existing.payloadHash !== payloadHash) {
      return {
        kind: 'conflict',
        message: `Idempotency key "${idempotencyKey}" already used with a different payload`,
      };
    }
    if (existing.status === 'in_flight') {
      return {
        kind: 'in_flight',
        message: `Action with idempotency key "${idempotencyKey}" is currently in flight`,
      };
    }
    return {
      kind: 'replay',
      result: { ...existing.result!, replayedFromCache: true },
    };
  }

  record(
    principalId: string,
    seatId: string,
    seatInstanceId: string,
    idempotencyKey: string,
    payloadHash: string,
    result: T,
  ): void {
    const key = this.makeKey(principalId, seatId, seatInstanceId, idempotencyKey);
    this.entries.set(key, {
      status: 'completed',
      payloadHash,
      result: { ...result },
      createdAt: Date.now(),
    });
    this.pruneIfNeeded();
  }

  abortInFlight(
    principalId: string,
    seatId: string,
    seatInstanceId: string,
    idempotencyKey: string,
    payloadHash: string,
  ): boolean {
    const key = this.makeKey(principalId, seatId, seatInstanceId, idempotencyKey);
    const existing = this.entries.get(key);
    if (!existing || existing.status !== 'in_flight' || existing.payloadHash !== payloadHash) {
      return false;
    }
    this.entries.delete(key);
    return true;
  }

  private pruneIfNeeded(): void {
    if (this.entries.size <= MAX_IDEMPOTENCY_ENTRIES) return;
    for (const [k, v] of this.entries.entries()) {
      if (v.status === 'completed') {
        this.entries.delete(k);
        if (this.entries.size <= MAX_IDEMPOTENCY_ENTRIES) break;
      }
    }
  }
}

function truncateUtf8(str: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) {
    return { text: str, truncated: false };
  }
  return {
    text: buf.subarray(0, maxBytes).toString('utf8'),
    truncated: true,
  };
}

const SENSITIVE_WINDOW_APP_RE =
  /password|keychain|1password|bitwarden|keepass|lastpass|dashlane|secrets|vault|authenticator|authy|钥匙串|密码/i;

function classifyGuestRpcError(err: unknown): { code: VmAgentErrorCode; message: string } {
  const msg = err instanceof Error ? err.message : String(err);
  if (/SCREEN_RECORDING_DENIED/i.test(msg)) {
    return { code: 'SCREEN_RECORDING_DENIED', message: msg };
  }
  if (/ACCESSIBILITY_DENIED/i.test(msg)) {
    return { code: 'ACCESSIBILITY_DENIED', message: msg };
  }
  if (
    /GUEST_DISCONNECTED|GUEST_NOT_CONNECTED|GUEST_RECONNECTED|GUEST_WRITE_FAILED|not connected|No guest agent/i.test(
      msg,
    )
  ) {
    return { code: 'GUEST_DISCONNECTED', message: msg };
  }
  if (/PERMISSION_DENIED/i.test(msg)) {
    return { code: 'PERMISSION_DENIED', message: msg };
  }
  return { code: 'INTERNAL_ERROR', message: msg };
}

const OVERLAY_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, '$1[REDACTED]$3'],
  [/(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth(?:orization)?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1[REDACTED]'],
];

/**
 * Sanitizes text for host overlay badges & live activity pills: strips control chars,
 * redacts inline credentials/tokens, and truncates strictly to `<= maxLen` characters (hard cap 120).
 */
export function sanitizeOverlayText(raw: string, maxLen = MAX_OVERLAY_TEXT_CHARS): string {
  const limit = Math.max(1, Math.min(MAX_OVERLAY_TEXT_CHARS, Math.floor(maxLen)));
  return sanitizeSpatialText(raw, limit);
}

function formatAgentBadgePrefix(agent?: AgentSessionIdentity): string {
  if (!agent) return 'Agent';
  const raw = agent.label || agent.harness || 'Agent';
  return sanitizeOverlayText(raw, 36) || 'Agent';
}

export interface GuestAckParams {
  all?: boolean;
  deltaVersion?: number;
  delta?: number;
  seatInstanceId?: string;
  directiveIds?: string[];
  ackDirectiveIds?: string[];
  dropIds?: string[];
  ackDropIds?: string[];
  coEditIds?: string[];
  ackCoEditIds?: string[];
  rewindId?: string;
  ackRewindId?: string;
}

export interface GuestAckResult {
  ok: boolean;
  code?: string;
  message?: string;
  floor: FloorSnapshot;
  ackedDelta: boolean;
  ackedDirectiveIds: string[];
  ackedDropIds: string[];
  ackedCoEditIds: string[];
  ackedRewindId: string | null;
  errors: string[];
}

export interface HumanHandbackWaitResult {
  status: 'handback' | 'cancelled' | 'timeout';
  delta: VmHumanDelta | null;
  floor: FloorSnapshot;
}

/**
 * Sanitizes human spatial directive/label text (up to `maxLen`, e.g. 200 chars): strips control chars,
 * redacts inline credentials/tokens, and truncates safely.
 */
export function sanitizeSpatialText(raw: string, maxLen = MAX_SPATIAL_INSTRUCTION_CHARS): string {
  const limit = Math.max(1, Math.min(MAX_SPATIAL_INSTRUCTION_CHARS, Math.floor(maxLen)));
  let clean = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [re, repl] of OVERLAY_SECRET_PATTERNS) {
    clean = clean.replace(re, repl);
  }
  if (clean.length <= limit) return clean;
  return limit > 1 ? `${clean.slice(0, limit - 1)}…` : clean.slice(0, limit);
}

/** Validates and normalizes a `[0, 1]` viewport rectangle so IEEE-754 `nx+nw <= 1` and `ny+nh <= 1` hold strictly. */
export function normalizeSpatialRect(rect: VmNormalizedRect | undefined): VmNormalizedRect | null {
  if (!rect || typeof rect !== 'object') return null;
  const { nx, ny, nw, nh } = rect;
  if (
    !Number.isFinite(nx) ||
    !Number.isFinite(ny) ||
    !Number.isFinite(nw) ||
    !Number.isFinite(nh)
  ) {
    return null;
  }
  if (nx < 0 || ny < 0 || nx > 1 || ny > 1 || nw <= 0 || nh <= 0) return null;
  if (nx + nw > 1 + 1e-6 || ny + nh > 1 + 1e-6) return null;
  const ix = Math.max(0, Math.min(10_000, Math.round(nx * 10_000)));
  const iy = Math.max(0, Math.min(10_000, Math.round(ny * 10_000)));
  let iw = Math.max(1, Math.min(10_000 - ix, Math.round(nw * 10_000)));
  let ih = Math.max(1, Math.min(10_000 - iy, Math.round(nh * 10_000)));
  while (iw > 0 && ix / 10_000 + iw / 10_000 > 1) iw -= 1;
  while (ih > 0 && iy / 10_000 + ih / 10_000 > 1) ih -= 1;
  if (iw <= 0 || ih <= 0) return null;
  return {
    nx: ix / 10_000,
    ny: iy / 10_000,
    nw: iw / 10_000,
    nh: ih / 10_000,
  };
}

/** Normalizes a logical guest display coordinate into `[0, 1]`, or `undefined` if extent is unavailable. */
export function normalizeOverlayCoord(value: number, extent: number | undefined): number | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    typeof extent !== 'number' ||
    !Number.isFinite(extent) ||
    extent <= 0
  ) {
    return undefined;
  }
  const clamped = Math.max(0, Math.min(1, value / extent));
  return Math.round(clamped * 10_000) / 10_000;
}

/** Normalizes a guest UI control bounding box into `[0, 1]` viewport coordinates for spotlight cutouts (#211). */
export function normalizeOverlayRect(
  bounds: VmBounds | undefined,
  displaySize: VmDisplaySize | undefined,
): VmAgentOverlayTargetRect | undefined {
  if (!bounds || !displaySize || displaySize.width <= 0 || displaySize.height <= 0) {
    return undefined;
  }
  if (
    !Number.isFinite(bounds.x) ||
    !Number.isFinite(bounds.y) ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    return undefined;
  }
  const x0 = Math.max(0, Math.min(1, bounds.x / displaySize.width));
  const y0 = Math.max(0, Math.min(1, bounds.y / displaySize.height));
  const x1 = Math.max(x0, Math.min(1, (bounds.x + bounds.width) / displaySize.width));
  const y1 = Math.max(y0, Math.min(1, (bounds.y + bounds.height) / displaySize.height));
  const ix0 = Math.round(x0 * 10_000);
  const iy0 = Math.round(y0 * 10_000);
  const ix1 = Math.round(x1 * 10_000);
  const iy1 = Math.round(y1 * 10_000);
  let inw = Math.min(10_000 - ix0, Math.max(0, ix1 - ix0));
  let inh = Math.min(10_000 - iy0, Math.max(0, iy1 - iy0));
  while (inw > 0 && ix0 / 10_000 + inw / 10_000 > 1) inw -= 1;
  while (inh > 0 && iy0 / 10_000 + inh / 10_000 > 1) inh -= 1;
  if (inw <= 0 || inh <= 0) return undefined;
  return {
    nx: ix0 / 10_000,
    ny: iy0 / 10_000,
    nw: inw / 10_000,
    nh: inh / 10_000,
  };
}

const SENSITIVE_TEXT_CONTROL_RE =
  /password|passwd|pwd|secret|token|otp|totp|passcode|pin\b|cvv|card.?number|verification|api.?key|private.?key|验证码|密码|密钥|口令|卡号/i;

/**
 * Fail-closed privacy redaction check for timeline checkpoint screenshot thumbnails (#280 / Codex P1-6):
 * rejects thumbnails whenever Guest reports `privacyRedacted`, focused control is null/missing/unknown
 * (cannot prove foreground control is not a password field), focused control is a password/sensitive
 * field, or the foreground app is a sensitive app (Keychain / 1Password / Passwords / etc.).
 */
export function shouldRedactCheckpointThumbnail(
  obs: Record<string, unknown> | null | undefined,
  knownActiveApp?: string | null,
): boolean {
  if (!obs || typeof obs !== 'object') return true;
  if (obs.privacyRedacted === true) return true;
  const candidateApps: string[] = [];
  if (typeof knownActiveApp === 'string' && knownActiveApp.trim()) {
    candidateApps.push(knownActiveApp.trim());
  }
  if (typeof obs.activeApp === 'string' && obs.activeApp.trim()) {
    candidateApps.push(obs.activeApp.trim());
  }
  if (Array.isArray(obs.apps)) {
    for (const a of obs.apps) {
      if (a && typeof a === 'object' && (a as { active?: unknown }).active === true) {
        const name = (a as { name?: unknown }).name;
        if (typeof name === 'string' && name.trim()) candidateApps.push(name.trim());
      }
    }
  }
  for (const app of candidateApps) {
    if (SENSITIVE_WINDOW_APP_RE.test(app)) return true;
  }
  // Codex P1-6: fail-closed unknown focus protection — if focusedElement is null/missing/without role,
  // we cannot verify the foreground control is NOT a password field, so redact fail-closed!
  const focused = obs.focusedElement;
  if (!focused || typeof focused !== 'object' || Array.isArray(focused)) {
    return true;
  }
  const f = focused as Record<string, unknown>;
  if (typeof f.role !== 'string' || !f.role.trim()) return true;
  if (f.redacted === true || f.isSecure === true) return true;
  if (/AXSecureTextField/i.test(f.role)) return true;
  if (typeof f.subrole === 'string' && /AXSecureTextField/i.test(f.subrole)) return true;
  if (typeof f.appName === 'string' && SENSITIVE_WINDOW_APP_RE.test(f.appName)) return true;
  if (typeof f.bundleId === 'string' && SENSITIVE_WINDOW_APP_RE.test(f.bundleId)) return true;
  if (typeof f.windowTitle === 'string' && SENSITIVE_TEXT_CONTROL_RE.test(f.windowTitle)) return true;
  if (typeof f.label === 'string' && SENSITIVE_TEXT_CONTROL_RE.test(f.label)) return true;
  if (typeof f.title === 'string' && SENSITIVE_TEXT_CONTROL_RE.test(f.title)) return true;
  return false;
}

function isSensitiveTextItem(item: VmTextSnapshotItem): boolean {
  if (item.redacted) return true;
  if (/AXSecureTextField/i.test(item.role)) return true;
  if (item.label && SENSITIVE_TEXT_CONTROL_RE.test(item.label)) return true;
  if (item.appName && SENSITIVE_WINDOW_APP_RE.test(item.appName)) return true;
  return false;
}

function sanitizeFocusedElement(
  raw: VmFocusedElementSummary | null | undefined,
): { focused: VmFocusedElementSummary | null; privacyRedacted: boolean } {
  if (!raw || typeof raw !== 'object' || typeof raw.role !== 'string') {
    return { focused: null, privacyRedacted: false };
  }
  const sensitive =
    Boolean(raw.redacted) ||
    /AXSecureTextField/i.test(raw.role) ||
    Boolean(raw.label && SENSITIVE_TEXT_CONTROL_RE.test(raw.label)) ||
    Boolean(raw.title && SENSITIVE_TEXT_CONTROL_RE.test(raw.title)) ||
    Boolean(raw.appName && SENSITIVE_WINDOW_APP_RE.test(raw.appName));
  return {
    privacyRedacted: sensitive,
    focused: {
      ...(raw.appName !== undefined ? { appName: raw.appName } : {}),
      ...(raw.bundleId !== undefined ? { bundleId: raw.bundleId } : {}),
      ...(raw.windowTitle !== undefined
        ? {
            windowTitle:
              raw.appName && SENSITIVE_WINDOW_APP_RE.test(raw.appName)
                ? null
                : raw.windowTitle
                  ? sanitizeOverlayText(raw.windowTitle, 120)
                  : raw.windowTitle,
          }
        : {}),
      role: raw.role,
      ...(raw.subrole ? { subrole: raw.subrole } : {}),
      ...(raw.label ? { label: sanitizeOverlayText(raw.label, 80) } : {}),
      ...(raw.title ? { title: sanitizeOverlayText(raw.title, 80) } : {}),
      ...(sensitive
        ? { redacted: true }
        : raw.value !== undefined
          ? { value: sanitizeOverlayText(raw.value, 120) }
          : {}),
      ...(raw.bounds ? { bounds: raw.bounds } : {}),
    },
  };
}

function sanitizeTextSnapshotItems(rawItems: VmTextSnapshotItem[]): {
  items: VmTextSnapshotItem[];
  privacyRedacted: boolean;
} {
  let privacyRedacted = false;
  const items: VmTextSnapshotItem[] = [];
  for (const item of rawItems) {
    if (!item || typeof item.role !== 'string') continue;
    if (isSensitiveTextItem(item)) {
      privacyRedacted = true;
      items.push({
        ...(item.appName !== undefined ? { appName: item.appName } : {}),
        role: item.role,
        ...(item.label ? { label: sanitizeOverlayText(item.label, 64) } : {}),
        value: '',
        redacted: true,
      });
      continue;
    }
    items.push({
      ...(item.appName !== undefined ? { appName: item.appName } : {}),
      role: item.role,
      ...(item.label ? { label: sanitizeOverlayText(item.label, 64) } : {}),
      value: sanitizeOverlayText(typeof item.value === 'string' ? item.value : '', 120),
    });
  }
  return { items, privacyRedacted };
}

/**
 * Pure semantic diff between pre-takeover and post-handoff visible text snapshots (#211).
 * Never emits values from password/sensitive controls and applies secondary credential redaction.
 */
export function diffVmTextSnapshots(
  before: VmTextSnapshotItem[],
  after: VmTextSnapshotItem[],
  folderChanges: VmFolderChangePublicItem[] = [],
): {
  textChanges: VmTextChangeItem[];
  pinnedHumanEdits: string[];
  privacyRedacted: boolean;
} {
  let privacyRedacted = false;

  const indexItems = (items: VmTextSnapshotItem[]) => {
    const map = new Map<string, { appName: string; role: string; label: string; value: string }>();
    const counts = new Map<string, number>();
    for (const item of items) {
      if (!item || typeof item.role !== 'string') continue;
      if (isSensitiveTextItem(item)) {
        privacyRedacted = true;
        continue;
      }
      const appName = sanitizeOverlayText(item.appName ?? '', 48);
      const role = item.role;
      const label = sanitizeOverlayText(item.label ?? '', 64);
      const baseKey = `${appName}\0${role}\0${label}`;
      const occ = counts.get(baseKey) ?? 0;
      counts.set(baseKey, occ + 1);
      const value = sanitizeOverlayText(typeof item.value === 'string' ? item.value : '', 120);
      map.set(`${baseKey}\0${occ}`, { appName, role, label, value });
    }
    return map;
  };

  const beforeMap = indexItems(before);
  const afterMap = indexItems(after);
  const textChanges: VmTextChangeItem[] = [];

  for (const [key, afterEntry] of afterMap.entries()) {
    if (textChanges.length >= MAX_TEXT_DIFF_ITEMS) break;
    const beforeEntry = beforeMap.get(key);
    const beforeVal = beforeEntry?.value ?? '';
    const afterVal = afterEntry.value;
    if (beforeVal !== afterVal && (beforeVal.length > 0 || afterVal.length > 0)) {
      textChanges.push({
        appName: afterEntry.appName || 'App',
        role: afterEntry.role,
        label: afterEntry.label || afterEntry.role,
        beforeValue: beforeVal,
        afterValue: afterVal,
      });
    }
  }

  // Also capture controls that had text before takeover and were cleared/removed
  for (const [key, beforeEntry] of beforeMap.entries()) {
    if (textChanges.length >= MAX_TEXT_DIFF_ITEMS) break;
    if (!afterMap.has(key) && beforeEntry.value.length > 0) {
      textChanges.push({
        appName: beforeEntry.appName || 'App',
        role: beforeEntry.role,
        label: beforeEntry.label || beforeEntry.role,
        beforeValue: beforeEntry.value,
        afterValue: '',
      });
    }
  }

  const pinnedHumanEdits: string[] = [];
  for (const ch of textChanges) {
    if (pinnedHumanEdits.length >= MAX_PINNED_EDITS) break;
    const beforeShort = ch.beforeValue.slice(0, 32);
    const afterShort = ch.afterValue.slice(0, 32);
    pinnedHumanEdits.push(
      beforeShort
        ? `[${ch.appName}] ${ch.label}: "${beforeShort}" → "${afterShort}"`
        : `[${ch.appName}] ${ch.label}: "${afterShort}"`,
    );
  }
  for (const fc of folderChanges) {
    if (pinnedHumanEdits.length >= MAX_PINNED_EDITS) break;
    if (fc.changedCount > 0) {
      pinnedHumanEdits.push(
        `[共享目录] ${fc.guestPath} (+${fc.added}/~${fc.modified}/-${fc.deleted})`,
      );
    }
  }

  return { textChanges, pinnedHumanEdits, privacyRedacted };
}

export function formatVmActionSubtitle(action: VmActAction): string {
  switch (action.kind) {
    case 'click':
      return `点击 (${Math.round(action.x)}, ${Math.round(action.y)})`;
    case 'double_click':
      return `双击 (${Math.round(action.x)}, ${Math.round(action.y)})`;
    case 'move':
      return `移动指针 (${Math.round(action.x)}, ${Math.round(action.y)})`;
    case 'drag':
      return `拖拽 (${Math.round(action.fromX)}, ${Math.round(action.fromY)}) → (${Math.round(action.toX)}, ${Math.round(action.toY)})`;
    case 'scroll':
      return `滚动页面 (${Math.round(action.deltaX)}, ${Math.round(action.deltaY)})`;
    case 'type':
      return `键入文本 (${action.text.length} 字符)`;
    case 'hotkey': {
      const mods = Array.isArray(action.modifiers) && action.modifiers.length > 0
        ? action.modifiers.join('+') + '+'
        : '';
      const keyDisp = action.key === ' ' ? 'Space' : sanitizeOverlayText(action.key, 24);
      return `快捷键 ${mods}${keyDisp}`;
    }
    case 'open_app':
      return `打开 ${sanitizeOverlayText(action.app, 48)}`;
    case 'wait':
      return `等待 ${Math.round(action.ms)}ms`;
  }
}

export function toSanitizedSharedFolderViews(grants: SharedFolderGrant[]): VmSharedFolderPublicView[] {
  const out: VmSharedFolderPublicView[] = [];
  for (const g of grants) {
    if (!g.enabled) continue;
    out.push({
      mountName: g.mountName,
      guestPath: `${VM_GUEST_SHARED_ROOT}/${g.mountName}`,
      mode: g.mode,
    });
  }
  return out;
}

/**
 * Sanitizes shared-folder change items before attaching to `VmHumanDelta` so host filesystem paths
 * and internal grant IDs are NEVER leaked to external MCP Agents (strictly `guestPath`).
 */
export function sanitizeFolderChangesForAgent(
  items: FolderChangeWatchItem[],
): VmFolderChangePublicItem[] {
  return items.map((item) => ({
    mountName: item.mountName,
    guestPath: `${VM_GUEST_SHARED_ROOT}/${item.mountName}`,
    changedCount: item.changedCount,
    added: item.added,
    modified: item.modified,
    deleted: item.deleted,
    skippedGit: item.skippedGit,
    updatedAt: item.updatedAt,
  }));
}

/**
 * Pure, Electron-free MCP Agent control plane for the isolated macOS VM seat (`vm_macos`).
 *
 * Enforces:
 * - Dedicated `FloorArbiter` 5-state lease & epoch gating (`Agent`, `TakingOver`, `Human`, `Reconciling`, `Paused`).
 * - Synchronous privacy blinding on human takeover + post-RPC epoch/state double-check so no screenshot/AX leaks across takeover.
 * - Mandatory `vm.floor.ack_delta` (`VmHumanDelta`) after human handback before `vm.act`/`vm.exec` can resume.
 * - `assessCommandRisk` policy gate (`ALLOW` / `HOLD` / `DENY`) backed by `ApprovalManager` Commit Card HOLD transactions.
 * - Per-(principal, seat, idempotencyKey) atomic deduplication across `vm.act` and `vm.exec`.
 * - Zero host-path leakage (`sharedFolders` and `pendingDelta.folderChanges` expose ONLY guest `/Volumes/My Shared Files/...`).
 */
const READ_ONLY_EXEC_PREFIX_RE =
  /^\s*(?:ls|ll|pwd|cat|head|tail|wc|stat|file|which|type|uname|whoami|id|date|ps|env|printenv|find|grep|rg|diff|echo|printf|git\s+(?:status|diff|log|branch|show|rev-parse|ls-files))\b/i;

const SHELL_WRITE_OPERATOR_RE = /(?:^|[^0-9])>>?\s*\S|\|\s*tee\b|&&\s*(?:rm|mv|cp|mkdir|touch|sed|perl|python|node|npm|git\s+(?:add|commit|checkout|reset|rm|mv))\b/i;

/**
 * Classifies whether a `vm.exec` command is potentially state-mutating so `VmManager`
 * can record debounced APFS `agent_milestone` timeline checkpoints without checkpointing pure reads.
 */
export function isMutatingVmCommand(command: string, risk?: VmCommandRiskAssessment): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (risk && risk.riskLevel !== 'low') return true;
  if (SHELL_WRITE_OPERATOR_RE.test(trimmed)) return true;
  if (READ_ONLY_EXEC_PREFIX_RE.test(trimmed) && !/[;\n]/.test(trimmed)) {
    return false;
  }
  return true;
}

export class VmAgentController {
  readonly arbiter: FloorArbiter;
  readonly approvalManager: ApprovalManager;
  private readonly principalId: string;
  private readonly holdTimeoutMs: number;
  private readonly hoverBrakeTimeoutMs: number;
  private readonly ghostPreviewMs: number;
  private readonly getVmState: () => VmLifecycleState;
  private readonly getEnabledFolders: () => SharedFolderGrant[];
  private readonly getFolderChanges: () => FolderChangeWatchItem[];
  private readonly callGuest: VmGuestRpcCaller;
  private readonly assessCommandRisk: VmCommandRiskEvaluator;
  private readonly assessGuiClickRisk: VmGuiClickRiskEvaluator;
  private readonly evaluateSpatialGeofence: VmSpatialGeofenceEvaluator;
  private readonly onOverlayEvent?: (payload: VmAgentOverlayPayload) => void;
  private readonly onSpatialStateChange?: (payload: VmSpatialOverlayPayload) => void;
  private readonly onAgentExecStateChange?: (active: boolean) => void;
  private readonly onAckCoEditDiffs?: (ids: string[]) => void;
  private readonly onAgentMilestone?: (label: string) => void;
  private readonly onStateChange?: () => void;

  private readonly actIdem = new VmIdempotencyStore<VmActResult>();
  private readonly execIdem = new VmIdempotencyStore<VmExecResult>();
  private readonly trajectoryStore = new TrajectoryStore({ recordingEnabled: false });
  private recentAgentActions: RecentAgentActionWindowEntry[] = [];
  private takeoverStartedAt = 0;
  private lastHandoffCompletedAt = 0;
  private preTakeoverDrainPromise: Promise<void> | null = null;
  private rewindInProgress = false;
  private recoveryReason: string | null = null;
  private inFlightGuestOps = 0;
  private readonly inFlightGuestWaiters = new Set<() => void>();

  private guestConnected = false;
  private guestPermissions: VmGuestPermissions = { accessibility: false, screenRecording: false };
  private displaySize: VmDisplaySize | undefined;
  private activeApp: string | null = null;
  private lastKnownApps: string[] = [];
  private lastFocusedElement: VmFocusedElementSummary | null = null;
  private lastTextSnapshot: VmTextSnapshotItem[] = [];
  private lastPrivacyRedacted = false;
  private preTakeoverActiveApp: string | null = null;
  private preTakeoverApps: string[] = [];
  private preTakeoverFocusedElement: VmFocusedElementSummary | null = null;
  private preTakeoverTextSnapshot: VmTextSnapshotItem[] = [];
  private preTakeoverPrivacyRedacted = false;
  private pendingVmDelta: VmHumanDelta | null = null;
  private sessionPinnedHumanEdits: string[] = [];
  private readonly handbackWaiters = new Set<
    (result: { status: 'handback' | 'cancelled'; delta: VmHumanDelta | null; floor: FloorSnapshot }) => void
  >();
  private agentActionText: string | null = null;
  private liveAction: VmLiveActionState | null = null;
  private liveActionClearTimer: ReturnType<typeof setTimeout> | null = null;
  private hoverBrakeActive = false;
  private readonly hoverBrakeWaiters = new Set<(reason: 'cleared' | 'takeover' | 'stopped') => void>();
  private readonly previewInterruptWaiters = new Set<
    (reason: 'hover_brake' | 'takeover' | 'stopped') => void
  >();
  private activitySeq = 1;
  private activityRing: Array<{ id: number; status: VmAgentOverlayActivityStatus; text: string }> = [];
  private spatialFences: VmSpatialFence[] = [];
  private spatialDirectives: VmSpatialDirective[] = [];
  private membraneDrops: VmMembraneDropItem[] = [];
  private coEditLocks: VmCoEditLockItem[] = [];
  private coEditDiffs: VmCoEditDiffEvent[] = [];

  constructor(opts: VmAgentControllerOptions) {
    this.principalId = opts.principalId ?? 'agent-default';
    this.holdTimeoutMs = opts.holdTimeoutMs ?? DEFAULT_HOLD_TIMEOUT_MS;
    this.hoverBrakeTimeoutMs = opts.hoverBrakeTimeoutMs ?? DEFAULT_HOVER_BRAKE_TIMEOUT_MS;
    this.ghostPreviewMs = opts.ghostPreviewMs ?? DEFAULT_GHOST_PREVIEW_MS;
    this.getVmState = opts.getVmState;
    this.getEnabledFolders = opts.getEnabledFolders;
    this.getFolderChanges = opts.getFolderChanges;
    this.callGuest = opts.callGuest;
    this.assessCommandRisk = opts.assessCommandRisk ?? assessVmCommandRisk;
    this.assessGuiClickRisk = opts.assessGuiClickRisk ?? assessVmGuiClickRisk;
    this.evaluateSpatialGeofence = opts.evaluateSpatialGeofence ?? evaluateVmSpatialGeofence;
    this.onOverlayEvent = opts.onOverlayEvent;
    this.onSpatialStateChange = opts.onSpatialStateChange;
    this.onAgentExecStateChange = opts.onAgentExecStateChange;
    this.onAckCoEditDiffs = opts.onAckCoEditDiffs;
    this.onAgentMilestone = opts.onAgentMilestone;
    this.onStateChange = opts.onStateChange;

    this.approvalManager = new ApprovalManager({
      onTransactionCreated: (tx, nonce) => {
        opts.onHoldCreated?.(tx, nonce);
        this.notifyStateChange();
      },
      onTransactionResolved: (tx) => {
        opts.onHoldResolved?.(tx);
        this.notifyStateChange();
      },
    });

    this.arbiter = new FloorArbiter({
      onCancelPendingHolds: (seatId, reason) => {
        this.approvalManager.cancelForSeat(seatId, reason);
        opts.onCancelPendingHolds?.();
      },
      onStateChange: () => {
        this.notifyStateChange();
      },
    });

    this.arbiter.registerSeat({
      seatId: VM_MACOS_SEAT_ID,
      seatInstanceId: `vm_${crypto.randomUUID()}`,
      principalId: this.principalId,
      initialState: 'Paused',
    });
  }

  // ---- Guest Agent & Lifecycle State Sync ----

  getGuestState(): {
    connected: boolean;
    permissions: VmGuestPermissions;
    displaySize?: VmDisplaySize;
    activeApp: string | null;
  } {
    return {
      connected: this.guestConnected,
      permissions: { ...this.guestPermissions },
      ...(this.displaySize ? { displaySize: { ...this.displaySize } } : {}),
      activeApp: this.activeApp,
    };
  }

  getFloorSnapshot(): FloorSnapshot {
    return this.arbiter.getSnapshot(VM_MACOS_SEAT_ID)!;
  }

  hasActiveHold(): boolean {
    return this.approvalManager.getActiveHoldCount(VM_MACOS_SEAT_ID) > 0;
  }

  getAgentActionText(): string | null {
    return this.agentActionText;
  }

  /**
   * Host-only transient live action telemetry (`preview` / `dispatched` / `observed` / `interrupted`,
   * Stage 5B #310). Pushed to Glass & Process Tree UI even when `recordingEnabled === false`, and
   * NEVER persisted into `TrajectoryStore` steps or exposed over MCP.
   */
  getLiveAction(): VmLiveActionState | null {
    return this.liveAction ? { ...this.liveAction } : null;
  }

  private setLiveAction(next: VmLiveActionState | null, autoClearMs = 0): void {
    if (this.liveActionClearTimer) {
      clearTimeout(this.liveActionClearTimer);
      this.liveActionClearTimer = null;
    }
    this.liveAction = next ? { ...next } : null;
    if (next && autoClearMs > 0) {
      const targetId = next.actionId;
      this.liveActionClearTimer = setTimeout(() => {
        this.liveActionClearTimer = null;
        if (this.liveAction?.actionId === targetId) {
          this.liveAction = null;
          this.notifyStateChange();
        }
      }, autoClearMs);
      this.liveActionClearTimer.unref?.();
    }
    this.notifyStateChange();
  }

  private updateLiveActionPhase(
    actionId: string,
    phase: VmLiveActionPhase,
    kind: string,
    label: string,
    startedAt: number,
    opts?: {
      cancellable?: boolean;
      appName?: string | null;
      autoClearMs?: number;
      agent?: AgentSessionIdentity;
    },
  ): void {
    const now = Date.now();
    this.setLiveAction(
      {
        actionId,
        phase,
        kind,
        label: sanitizeOverlayText(label, MAX_OVERLAY_TEXT_CHARS),
        source: 'agent',
        cancellable: opts?.cancellable ?? phase === 'preview',
        startedAt,
        updatedAt: now,
        ...(opts?.appName !== undefined ? { appName: opts.appName } : { appName: this.activeApp }),
        ...(opts?.agent ? { agent: { ...opts.agent } } : {}),
      },
      opts?.autoClearMs ?? 0,
    );
  }

  getSessionPinnedHumanEdits(): string[] {
    return [...this.sessionPinnedHumanEdits];
  }

  private wakeHandbackWaiters(
    status: 'handback' | 'cancelled',
    delta: VmHumanDelta | null,
    floor: FloorSnapshot,
  ): void {
    if (this.handbackWaiters.size === 0) return;
    const waiters = [...this.handbackWaiters];
    this.handbackWaiters.clear();
    for (const wake of waiters) {
      try {
        wake({ status, delta, floor });
      } catch {}
    }
  }

  isHoverBrakeActive(): boolean {
    return this.hoverBrakeActive;
  }

  /**
   * Host-only hover soft-brake gate (#211 Direction 2):
   * When human pointer enters the live macOS VM glass without clicking, Agent actions softly yield
   * until the mouse leaves (or wake immediately with `HUMAN_TAKEOVER_ACTIVE` if human clicks to take over).
   */
  setHoverBrake(active: boolean): void {
    const floor = this.getFloorSnapshot();
    const next = Boolean(active) && floor.state === 'Agent' && !this.hasActiveHold();
    if (next === this.hoverBrakeActive) return;
    this.hoverBrakeActive = next;
    if (next) {
      this.wakePreviewWaiters('hover_brake');
      this.emitVisibleOverlay({
        hoverBrake: true,
        kind: 'observe',
        badge: '⏸ 悬停软刹车 · 移开继续 / 点击接管',
      });
    } else {
      this.wakeHoverBrakeWaiters('cleared');
      if (floor.canAgentObserve) {
        this.emitVisibleOverlay({
          hoverBrake: false,
          kind: 'observe',
          badge: 'Agent · 协作已恢复',
        });
      }
    }
    this.notifyStateChange();
  }

  getPendingVmDelta(): VmHumanDelta | null {
    const snap = this.getFloorSnapshot();
    return snap.canAgentObserve ? this.pendingVmDelta : null;
  }

  // ---- Host-Only Spatial Geofence & Sketch-to-Steer Directive Control Plane (#225 Wave 2; ZERO MCP write exposure!) ----

  getSpatialSummary(): {
    fenceCount: number;
    directiveCount: number;
    pendingDirectiveCount: number;
  } {
    const pendingDirectiveCount = this.spatialDirectives.filter((d) => d.status === 'pending').length;
    return {
      fenceCount: this.spatialFences.length,
      directiveCount: this.spatialDirectives.length,
      pendingDirectiveCount,
    };
  }

  getSpatialFences(): VmSpatialFence[] {
    return this.spatialFences.map((f) => {
      const pixelBounds = this.rectToPixelBounds(f.rect) ?? f.pixelBounds;
      return {
        id: f.id,
        kind: f.kind,
        rect: { ...f.rect },
        ...(pixelBounds ? { pixelBounds: { ...pixelBounds } } : {}),
        ...(f.label ? { label: f.label } : {}),
        createdAt: f.createdAt,
      };
    });
  }

  getSpatialDirectives(): VmSpatialDirective[] {
    return this.spatialDirectives.map((d) => {
      const pixelBounds = this.rectToPixelBounds(d.rect) ?? d.pixelBounds;
      return {
        id: d.id,
        rect: { ...d.rect },
        ...(pixelBounds ? { pixelBounds: { ...pixelBounds } } : {}),
        instruction: d.instruction,
        controlsInBox: d.controlsInBox.map((c) => ({
          ...c,
          bounds: { ...c.bounds },
        })),
        status: d.status,
        createdAt: d.createdAt,
        ...(d.privacyRedacted ? { privacyRedacted: true } : {}),
      };
    });
  }

  /**
   * Host-only mutator: adds a human-drawn visual geofence (`allow` green zone or `deny` red zone).
   * Strictly bounded to `<= 8` fences; never exposed as an MCP write tool.
   */
  addSpatialFence(
    kind: VmSpatialFenceKind,
    rect: VmNormalizedRect,
    rawLabel?: string,
  ): VmSpatialFence {
    if (kind !== 'allow' && kind !== 'deny') {
      throw new Error(`Invalid spatial fence kind: "${String(kind)}"`);
    }
    const normRect = normalizeSpatialRect(rect);
    if (!normRect) {
      throw new Error('Invalid normalized rectangle for spatial fence');
    }
    const label =
      typeof rawLabel === 'string' && rawLabel.trim().length > 0
        ? sanitizeSpatialText(rawLabel, MAX_SPATIAL_LABEL_CHARS)
        : undefined;
    const pixelBounds = this.rectToPixelBounds(normRect);
    const fence: VmSpatialFence = {
      id: `fence_${crypto.randomUUID().slice(0, 8)}`,
      kind,
      rect: normRect,
      ...(pixelBounds ? { pixelBounds } : {}),
      ...(label ? { label } : {}),
      createdAt: Date.now(),
    };
    while (this.spatialFences.length >= MAX_SPATIAL_FENCES) {
      this.spatialFences.shift();
    }
    this.spatialFences.push(fence);
    this.emitSpatialState();
    this.notifyStateChange();
    return {
      ...fence,
      rect: { ...fence.rect },
      ...(fence.pixelBounds ? { pixelBounds: { ...fence.pixelBounds } } : {}),
    };
  }

  /**
   * Host-only mutator: records a human Sketch-to-Steer spatial directive and best-effort probes
   * visible non-sensitive AX controls inside the box (ONLY when `canAgentObserve === true`; NEVER in `Human` state).
   */
  async addSpatialDirective(
    rect: VmNormalizedRect,
    rawInstruction: string,
  ): Promise<VmSpatialDirective> {
    const normRect = normalizeSpatialRect(rect);
    if (!normRect) {
      throw new Error('Invalid normalized rectangle for spatial directive');
    }
    const instruction = sanitizeSpatialText(
      typeof rawInstruction === 'string' ? rawInstruction : '',
      MAX_SPATIAL_INSTRUCTION_CHARS,
    );
    if (!instruction) {
      throw new Error('Spatial directive instruction must be non-empty');
    }

    const pixelBounds = this.rectToPixelBounds(normRect);
    const directive: VmSpatialDirective = {
      id: `dir_${crypto.randomUUID().slice(0, 8)}`,
      rect: normRect,
      ...(pixelBounds ? { pixelBounds } : {}),
      instruction,
      controlsInBox: [],
      status: 'pending',
      createdAt: Date.now(),
    };

    while (this.spatialDirectives.length >= MAX_SPATIAL_DIRECTIVES) {
      const ackIdx = this.spatialDirectives.findIndex((d) => d.status === 'acknowledged');
      if (ackIdx >= 0) {
        this.spatialDirectives.splice(ackIdx, 1);
      } else {
        this.spatialDirectives.shift();
      }
    }
    this.spatialDirectives.push(directive);
    this.emitSpatialState();
    this.notifyStateChange();

    // Privacy invariant: NEVER probe guest controls while Human holds control or VM is Paused!
    const startSnap = this.getFloorSnapshot();
    if (
      startSnap.canAgentObserve &&
      this.guestConnected &&
      this.getVmState() === 'running' &&
      pixelBounds
    ) {
      const probed = await this.probeGuestRegionSafe(pixelBounds);
      // Post-RPC privacy double-check: discard if Human took over, epoch rotated, or spatial state was cleared
      const postSnap = this.getFloorSnapshot();
      const stillPresent = this.spatialDirectives.includes(directive);
      if (
        stillPresent &&
        postSnap.canAgentObserve &&
        postSnap.epoch === startSnap.epoch &&
        postSnap.seatInstanceId === startSnap.seatInstanceId
      ) {
        directive.controlsInBox = probed.controls;
        if (probed.privacyRedacted) {
          directive.privacyRedacted = true;
        }
        this.notifyStateChange();
      }
    }

    return {
      ...directive,
      rect: { ...directive.rect },
      ...(directive.pixelBounds ? { pixelBounds: { ...directive.pixelBounds } } : {}),
      controlsInBox: directive.controlsInBox.map((c) => ({ ...c, bounds: { ...c.bounds } })),
    };
  }

  /** Host-only mutator: clears all spatial fences and Sketch-to-Steer directives. */
  clearSpatialState(): void {
    const hadAny = this.spatialFences.length > 0 || this.spatialDirectives.length > 0;
    this.spatialFences = [];
    this.spatialDirectives = [];
    this.emitSpatialState();
    if (hadAny) {
      this.notifyStateChange();
    }
  }

  // ---- Host-Only Permeable File Membrane & Co-Edit Control Plane (#237 Wave 3; ZERO MCP write exposure!) ----

  /** Records sanitized host file drops cloned into the VM sandbox inbox (strictly guestPath, <= 12 items). */
  recordMembraneDrops(items: readonly VmMembraneDropItem[]): void {
    if (!Array.isArray(items) || items.length === 0) return;
    for (const raw of items) {
      if (!raw || typeof raw.id !== 'string' || typeof raw.guestPath !== 'string') continue;
      while (this.membraneDrops.length >= MAX_MEMBRANE_DROPS) {
        const ackIdx = this.membraneDrops.findIndex((d) => d.status === 'acknowledged');
        if (ackIdx >= 0) {
          this.membraneDrops.splice(ackIdx, 1);
        } else {
          this.membraneDrops.shift();
        }
      }
      this.membraneDrops.push({
        id: raw.id,
        fileName: sanitizeOverlayText(raw.fileName, 96),
        guestPath: raw.guestPath,
        isDirectory: Boolean(raw.isDirectory),
        sizeBytes: Math.max(0, Math.round(Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : 0)),
        cloneMethod: raw.cloneMethod === 'apfs_clone' ? 'apfs_clone' : 'copy_fallback',
        status: raw.status === 'acknowledged' ? 'acknowledged' : 'pending',
        droppedAt: Number.isFinite(raw.droppedAt) ? raw.droppedAt : Date.now(),
      });
    }
    this.notifyStateChange();
  }

  /** Synchronizes host-tracked live co-edit locks & sanitized diff events from `CoEditMembraneTracker`. */
  updateCoEditState(state: {
    activeLocks: readonly VmCoEditLockItem[];
    recentDiffs: readonly VmCoEditDiffEvent[];
  }): void {
    const nowTs = Date.now();
    this.coEditLocks = (Array.isArray(state.activeLocks) ? state.activeLocks : [])
      .filter((l) => l && typeof l.guestPath === 'string' && l.expiresAt > nowTs)
      .map((l) => ({ ...l }));
    this.coEditDiffs = (Array.isArray(state.recentDiffs) ? state.recentDiffs : [])
      .filter((d) => d && typeof d.id === 'string' && typeof d.guestPath === 'string')
      .slice(-MAX_COEDIT_DIFFS)
      .map((d) => ({ ...d }));
    this.notifyStateChange();
  }

  getMembraneSummary(): {
    pendingDropCount: number;
    totalDropCount: number;
    activeLockCount: number;
    coEditBadge: string | null;
  } {
    const nowTs = Date.now();
    const liveLocks = this.coEditLocks.filter((l) => l.expiresAt > nowTs);
    if (liveLocks.length !== this.coEditLocks.length) {
      this.coEditLocks = liveLocks;
    }
    const pendingDropCount = this.membraneDrops.filter((d) => d.status === 'pending').length;
    let coEditBadge: string | null = null;
    if (liveLocks.length === 1) {
      const base = path.posix.basename(liveLocks[0]!.relativePath);
      coEditBadge = sanitizeOverlayText(`✏️ 协编避让：${base}`, 120);
    } else if (liveLocks.length > 1) {
      const base = path.posix.basename(liveLocks[0]!.relativePath);
      coEditBadge = sanitizeOverlayText(`✏️ 协编避让：${base} 等 ${liveLocks.length} 个文件`, 120);
    }
    return {
      pendingDropCount,
      totalDropCount: this.membraneDrops.length,
      activeLockCount: liveLocks.length,
      coEditBadge,
    };
  }

  getMembraneState(canObserve: boolean): VmMembraneState {
    const nowTs = Date.now();
    const liveLocks = this.coEditLocks
      .filter((l) => l.expiresAt > nowTs)
      .map((l) => ({ ...l }));
    if (!canObserve) {
      // Total privacy blinding during Human/TakingOver/Paused states: hide drops, activeLocks, and recentDiffs (P0-4)
      return {
        inboxMountName: MEMBRANE_INBOX_MOUNT_NAME,
        inboxGuestRoot: MEMBRANE_INBOX_GUEST_ROOT,
        drops: [],
        activeLocks: [],
        recentDiffs: [],
      };
    }
    return {
      inboxMountName: MEMBRANE_INBOX_MOUNT_NAME,
      inboxGuestRoot: MEMBRANE_INBOX_GUEST_ROOT,
      drops: this.membraneDrops.map((d) => ({ ...d })),
      activeLocks: liveLocks,
      recentDiffs: this.coEditDiffs.map((d) => ({ ...d })),
    };
  }

  // ---- Host-Only Unified Semantic Trajectory & Synchronized Rewind Control Plane (#271 Wave 4; ZERO MCP write exposure!) ----

  getTimelineState(): VmTimelineSummary {
    return this.trajectoryStore.getHostTimelineState();
  }

  getTimelineCounts(): {
    stepCount: number;
    checkpointCount: number;
    recordingEnabled: boolean;
    recordingStatus: VmTrajectoryRecordingStatus;
    workspaceRevision: number;
    recoveryRequired: boolean;
    recoveryReason: string | null;
    pendingRewind: VmRewindDirective | null;
  } {
    return {
      stepCount: this.trajectoryStore.getTotalSteps(),
      checkpointCount: this.trajectoryStore.listCheckpoints({ includeThumbnails: false }).length,
      recordingEnabled: this.trajectoryStore.isRecordingEnabled(),
      recordingStatus: this.trajectoryStore.getRecordingStatus(),
      workspaceRevision: this.trajectoryStore.getWorkspaceRevision(),
      recoveryRequired: this.trajectoryStore.isRecoveryRequired(),
      recoveryReason: this.recoveryReason,
      pendingRewind: this.trajectoryStore.getPendingRewind(),
    };
  }

  ingestGuestTrajectoryEvents(
    rawEvents: readonly RawGuestTrajectoryEvent[],
    opts?: { handoffDrain?: boolean; force?: boolean; floorStateOverride?: string },
  ): VmRecordedStep[] {
    if (!Array.isArray(rawEvents) || rawEvents.length === 0) return [];
    this.pruneRecentAgentActions();
    const recorded = this.trajectoryStore.recordGuestEvents(rawEvents, {
      floorState: opts?.floorStateOverride ?? this.getFloorSnapshot().state,
      handoffDrain: opts?.handoffDrain === true,
      takeoverStartedAt: opts?.handoffDrain ? this.takeoverStartedAt : undefined,
      recentAgentActions: this.recentAgentActions,
      force: opts?.force === true,
    });
    if (recorded.length > 0) {
      this.notifyStateChange();
    }
    return recorded;
  }

  setTrajectoryRecording(enabled: boolean): boolean {
    const next = this.trajectoryStore.setRecordingEnabled(enabled);
    this.notifyStateChange();
    return next;
  }

  setTrajectoryRecordingStatus(status: VmTrajectoryRecordingStatus): VmTrajectoryRecordingStatus {
    const next = this.trajectoryStore.setRecordingStatus(status);
    this.notifyStateChange();
    return next;
  }

  getWorkspaceRevision(): number {
    return this.trajectoryStore.getWorkspaceRevision();
  }

  bumpWorkspaceRevision(): number {
    const rev = this.trajectoryStore.bumpWorkspaceRevision();
    this.actIdem.clear();
    this.execIdem.clear();
    this.notifyStateChange();
    return rev;
  }

  isRecoveryRequired(): boolean {
    return this.trajectoryStore.isRecoveryRequired();
  }

  getRecoveryReason(): string | null {
    return this.recoveryReason;
  }

  /**
   * Host-only persistent recovery lock (P0-2/P0-3; ZERO MCP write exposure):
   * locks all Agent write calls (`vm.act` / `vm.exec`) with `RECOVERY_REQUIRED` until the human
   * explicitly verifies the workspace and acknowledges recovery in the host UI.
   */
  setRecoveryRequired(active: boolean, reason?: string): void {
    const next = Boolean(active);
    const nextReason = next
      ? reason && reason.trim()
        ? sanitizeOverlayText(reason.trim(), 200)
        : (this.recoveryReason ?? '工作区恢复状态未确认，已锁定 Agent 写入，请在时间轴核对后解除')
      : null;
    const changed =
      next !== this.trajectoryStore.isRecoveryRequired() || nextReason !== this.recoveryReason;
    this.trajectoryStore.setRecoveryRequired(next);
    this.recoveryReason = nextReason;
    if (next) {
      this.actIdem.clear();
      this.execIdem.clear();
      this.approvalManager.cancelForSeat(VM_MACOS_SEAT_ID, 'policy_revoked');
      this.emitVisibleOverlay({
        kind: 'hold',
        badge: '⛔ 工作区需恢复核对 · 已锁定 Agent 写入',
      });
    }
    if (changed) {
      this.notifyStateChange();
    }
  }

  getInFlightGuestOpsCount(): number {
    return this.inFlightGuestOps;
  }

  /**
   * Waits up to `timeoutMs` for all in-flight `guest.act` / `guest.exec` VSOCK calls to finish
   * before a host workspace restore touches shared folders (P0-2/P0-3 writer quiescence gate).
   */
  async waitForInFlightGuestOps(timeoutMs = 3_000): Promise<boolean> {
    if (this.inFlightGuestOps <= 0) return true;
    const waitMs = Math.max(0, Math.floor(timeoutMs));
    if (waitMs === 0) return false;
    return await new Promise<boolean>((resolve) => {
      const onDrained = () => {
        clearTimeout(timer);
        this.inFlightGuestWaiters.delete(onDrained);
        resolve(this.inFlightGuestOps <= 0);
      };
      const timer = setTimeout(() => {
        this.inFlightGuestWaiters.delete(onDrained);
        resolve(this.inFlightGuestOps <= 0);
      }, waitMs);
      timer.unref?.();
      this.inFlightGuestWaiters.add(onDrained);
    });
  }

  private enterInFlightGuestOp(): () => void {
    this.inFlightGuestOps += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightGuestOps = Math.max(0, this.inFlightGuestOps - 1);
      if (this.inFlightGuestOps === 0 && this.inFlightGuestWaiters.size > 0) {
        for (const wake of [...this.inFlightGuestWaiters]) {
          this.inFlightGuestWaiters.delete(wake);
          wake();
        }
      }
    };
  }

  recordCheckpoint(input: RecordCheckpointInput): VmTimelineCheckpoint {
    const cp = this.trajectoryStore.recordCheckpoint(input);
    this.notifyStateChange();
    return cp;
  }

  getCheckpoint(checkpointId: string): VmTimelineCheckpoint | null {
    return this.trajectoryStore.getCheckpoint(checkpointId);
  }

  /**
   * Host-only anti-TOCTOU lock held during `rewindToCheckpoint()` (`pre_rewind` checkpoint +
   * APFS `restoreSnapshot`) so Agent writes and in-flight HOLDs cannot mutate folders mid-rewind (#280).
   */
  setRewindInProgress(active: boolean): void {
    const next = Boolean(active);
    if (next === this.rewindInProgress) return;
    this.rewindInProgress = next;
    if (next) {
      this.approvalManager.cancelForSeat(VM_MACOS_SEAT_ID, 'policy_revoked');
      this.emitVisibleOverlay({
        kind: 'observe',
        badge: '↺ 正在执行时间轴倒带，已暂停 Agent 写入…',
      });
    }
    this.notifyStateChange();
  }

  isRewindInProgress(): boolean {
    return this.rewindInProgress;
  }

  /**
   * Host-only mutator: commits a synchronized memory rewind directive, clears stale idempotency caches,
   * cancels pre-rewind pending HOLD cards, and hard-gates Agent writes until `ackRewindId` is acknowledged.
   */
  commitRewind(input: SetPendingRewindInput): VmRewindDirective {
    const directive = this.trajectoryStore.setPendingRewind(input);
    this.actIdem.clear();
    this.execIdem.clear();
    this.approvalManager.cancelForSeat(VM_MACOS_SEAT_ID, 'policy_revoked');
    this.pushActivity('active', `↺ 已倒带至「${directive.targetLabel}」`);
    this.emitVisibleOverlay({
      kind: 'observe',
      badge: `↺ 已倒带至「${directive.targetLabel}」· 等待 AI 确认新思路`,
    });
    this.notifyStateChange();
    return directive;
  }

  exportTrajectoryJsonl(opts?: { includeThumbnails?: boolean }): string {
    return this.trajectoryStore.exportJsonl(opts);
  }

  listActiveCheckpointSnapshotIdsByGrant(): Map<string, string[]> {
    return this.trajectoryStore.listActiveSnapshotIdsByGrant();
  }

  handleGuestAgentEvent(ev: {
    connected: boolean;
    permissions: VmGuestPermissions;
    displaySize?: VmDisplaySize;
  }): void {
    this.guestConnected = Boolean(ev.connected);
    this.guestPermissions = {
      accessibility: Boolean(ev.permissions?.accessibility),
      screenRecording: Boolean(ev.permissions?.screenRecording),
    };
    if (ev.displaySize) {
      this.displaySize = { ...ev.displaySize };
    } else if (!this.guestConnected) {
      this.displaySize = undefined;
    }
    if (!this.guestConnected) {
      const recStatus = this.trajectoryStore.getRecordingStatus();
      if (recStatus === 'on' || recStatus === 'pending_stop') {
        this.trajectoryStore.setRecordingStatus('unknown');
      }
      this.activeApp = null;
      this.hoverBrakeActive = false;
      this.wakeHoverBrakeWaiters('stopped');
      this.wakePreviewWaiters('stopped');
      this.approvalManager.cancelForSeat(VM_MACOS_SEAT_ID, 'seat_closed');
      this.clearOverlay(false);
    }
    this.notifyStateChange();
  }

  onVmStartedFresh(): void {
    this.actIdem.clear();
    this.execIdem.clear();
    this.hoverBrakeActive = false;
    this.wakeHoverBrakeWaiters('stopped');
    this.wakePreviewWaiters('stopped');
    this.pendingVmDelta = null;
    this.agentActionText = null;
    if (this.liveActionClearTimer) {
      clearTimeout(this.liveActionClearTimer);
      this.liveActionClearTimer = null;
    }
    this.liveAction = null;
    this.activeApp = null;
    this.lastKnownApps = [];
    this.lastFocusedElement = null;
    this.lastTextSnapshot = [];
    this.lastPrivacyRedacted = false;
    this.preTakeoverPrivacyRedacted = false;
    this.preTakeoverActiveApp = null;
    this.preTakeoverApps = [];
    this.preTakeoverFocusedElement = null;
    this.preTakeoverTextSnapshot = [];
    this.preTakeoverPrivacyRedacted = false;
    this.spatialFences = [];
    this.spatialDirectives = [];
    this.membraneDrops = [];
    this.coEditLocks = [];
    this.coEditDiffs = [];
    this.recentAgentActions = [];
    this.takeoverStartedAt = 0;
    this.lastHandoffCompletedAt = 0;
    this.preTakeoverDrainPromise = null;
    this.sessionPinnedHumanEdits = [];
    this.rewindInProgress = false;
    this.trajectoryStore.clear();
    this.arbiter.unregisterSeat(VM_MACOS_SEAT_ID);
    this.arbiter.registerSeat({
      seatId: VM_MACOS_SEAT_ID,
      seatInstanceId: `vm_${crypto.randomUUID()}`,
      principalId: this.principalId,
      initialState: 'Agent',
    });
    this.wakeHandbackWaiters('cancelled', null, this.getFloorSnapshot());
    this.clearOverlay(true);
    this.emitSpatialState();
    this.notifyStateChange();
  }

  onVmPaused(reason = 'vm_paused'): void {
    this.hoverBrakeActive = false;
    this.wakeHoverBrakeWaiters('stopped');
    this.wakePreviewWaiters('stopped');
    this.agentActionText = null;
    if (this.liveActionClearTimer) {
      clearTimeout(this.liveActionClearTimer);
      this.liveActionClearTimer = null;
    }
    this.liveAction = null;
    this.pendingVmDelta = null;
    this.arbiter.pauseSeat(VM_MACOS_SEAT_ID, reason, 'policy_revoked');
    this.clearOverlay(false);
    this.notifyStateChange();
  }

  onVmResumedFromPause(): void {
    const cur = this.getFloorSnapshot();
    if (cur.state !== 'Paused') return;
    const capturedAt = Date.now();
    const { snapshot } = this.arbiter.handoffToReconciling(VM_MACOS_SEAT_ID, {
      coverage: 'complete',
      changed: [],
      deleted: [],
      added: [],
      urlBefore: 'vm://macos',
      urlAfter: 'vm://macos',
      urlChanged: false,
      redactedCount: 0,
      capturedAt,
    });
    const folderChanges = sanitizeFolderChangesForAgent(this.getFolderChanges());
    const totalFolderChangedCount = folderChanges.reduce((sum, item) => sum + item.changedCount, 0);
    this.pendingVmDelta = {
      deltaVersion: snapshot.pendingDeltaVersion!,
      seatId: VM_MACOS_SEAT_ID,
      seatInstanceId: snapshot.seatInstanceId,
      epoch: snapshot.epoch,
      capturedAt,
      summary: 'VM resumed from paused state; acknowledge delta before acting',
      beforeActiveApp: this.activeApp,
      afterActiveApp: this.activeApp,
      changedApps: [],
      changedWindows: [],
      folderChanges,
      totalFolderChangedCount,
    };
    this.notifyStateChange();
  }

  onVmStopped(reason = 'vm_stopped'): void {
    this.actIdem.clear();
    this.execIdem.clear();
    this.hoverBrakeActive = false;
    this.wakeHoverBrakeWaiters('stopped');
    this.wakePreviewWaiters('stopped');
    this.guestConnected = false;
    this.guestPermissions = { accessibility: false, screenRecording: false };
    this.displaySize = undefined;
    this.activeApp = null;
    this.lastKnownApps = [];
    this.lastFocusedElement = null;
    this.lastTextSnapshot = [];
    this.lastPrivacyRedacted = false;
    this.preTakeoverPrivacyRedacted = false;
    this.pendingVmDelta = null;
    this.sessionPinnedHumanEdits = [];
    this.agentActionText = null;
    if (this.liveActionClearTimer) {
      clearTimeout(this.liveActionClearTimer);
      this.liveActionClearTimer = null;
    }
    this.liveAction = null;
    this.spatialFences = [];
    this.spatialDirectives = [];
    this.membraneDrops = [];
    this.coEditLocks = [];
    this.coEditDiffs = [];
    this.rewindInProgress = false;
    this.trajectoryStore.setRecordingStatus('off');
    this.arbiter.pauseSeat(VM_MACOS_SEAT_ID, reason, 'seat_closed');
    this.wakeHandbackWaiters('cancelled', null, this.getFloorSnapshot());
    this.clearOverlay(true);
    this.emitSpatialState();
    this.notifyStateChange();
  }

  /**
   * Synchronously revokes Agent observation & write leases, cancels all pending VM Commit Card HOLDs,
   * wakes any hover soft-brake / ghost-preview waiters, clears host Agent visual overlay,
   * and transitions `vm_macos` into `Human` (privacy-blinded).
   */
  beginHumanTakeover(): FloorSnapshot {
    this.preTakeoverActiveApp = this.activeApp;
    this.preTakeoverApps = [...this.lastKnownApps];
    this.preTakeoverFocusedElement = this.lastFocusedElement ? { ...this.lastFocusedElement } : null;
    this.preTakeoverTextSnapshot = this.lastTextSnapshot.map((item) => ({ ...item }));
    this.preTakeoverPrivacyRedacted = this.lastPrivacyRedacted;
    this.takeoverStartedAt = Date.now();
    this.hoverBrakeActive = false;
    this.pendingVmDelta = null;
    this.agentActionText = null;
    if (
      this.liveAction &&
      (this.liveAction.phase === 'preview' || this.liveAction.phase === 'dispatched')
    ) {
      this.setLiveAction(
        {
          ...this.liveAction,
          phase: 'interrupted',
          cancellable: false,
          updatedAt: Date.now(),
        },
        1_500,
      );
    }

    const begin = this.arbiter.beginTakeover(VM_MACOS_SEAT_ID, 'manual_button');
    const confirmed = this.arbiter.confirmTakeover(
      VM_MACOS_SEAT_ID,
      begin.snapshot.epoch,
      begin.focusSeq,
    );
    this.wakeHoverBrakeWaiters('takeover');
    this.wakePreviewWaiters('takeover');
    this.clearOverlay(true);
    this.preTakeoverDrainPromise = this.drainPreTakeoverTrajectorySafe(
      confirmed.snapshot.epoch,
      confirmed.snapshot.seatInstanceId,
      this.takeoverStartedAt,
    );
    this.notifyStateChange();
    return confirmed.snapshot;
  }

  /**
   * Called if user switches away from the macOS tab or hides Glass while holding Human takeover
   * without clicking Handoff: pauses fail-closed so Agent cannot observe or act until explicit Handoff.
   */
  pauseHumanOnSurfaceSwitch(): void {
    const cur = this.getFloorSnapshot();
    if (cur.state === 'Human' || cur.state === 'TakingOver') {
      this.hoverBrakeActive = false;
      this.wakeHoverBrakeWaiters('stopped');
      this.wakePreviewWaiters('stopped');
      this.arbiter.pauseSeat(VM_MACOS_SEAT_ID, 'switched_away_from_macos', 'human_takeover');
      this.clearOverlay(true);
      this.notifyStateChange();
    }
  }

  /**
   * Transitions `Human` / `Paused` -> `Reconciling`, captures a sanitized `VmHumanDelta`
   * (app/window changes + sanitized shared folder changes without hostPath), and requires
   * explicit `vm.floor.ack_delta` before Agent writes may resume.
   */
  async completeHumanHandoff(): Promise<{ snapshot: FloorSnapshot; delta: VmHumanDelta }> {
    const cur = this.getFloorSnapshot();
    if (cur.state !== 'Human' && cur.state !== 'Paused') {
      throw new Error(`Cannot handoff vm_macos from state "${cur.state}"`);
    }
    const startEpoch = cur.epoch;
    const startInstanceId = cur.seatInstanceId;

    let afterActiveApp: string | null = this.activeApp;
    let afterApps: string[] = [...this.lastKnownApps];
    let changedWindows: string[] = [];
    let afterFocused: VmFocusedElementSummary | null = null;
    let afterTextSnapshot: VmTextSnapshotItem[] = [];
    let privacyRedacted = this.preTakeoverPrivacyRedacted;
    let postPrivacyRedacted = false;

    // Best-effort wait for any in-flight takeover pre-drain so pre-takeover & handoff drains do not race (capped at 400ms)
    if (this.preTakeoverDrainPromise) {
      const pendingPreDrain = this.preTakeoverDrainPromise;
      await Promise.race([
        pendingPreDrain.catch(() => {}),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 400);
          t.unref?.();
        }),
      ]);
    }

    // Best-effort post-handoff snapshot (ONLY after human explicitly clicked Handoff!)
    if (this.guestConnected && this.getVmState() === 'running') {
      try {
        const obs = await this.callGuest(
          'guest.observe',
          { want: ['apps', 'windows', 'focused'] },
          2_500,
        );
        // Re-verify epoch/instance/state BEFORE storing observed metadata or transitioning state (#192 #2)
        const mid = this.getFloorSnapshot();
        if (
          mid.epoch !== startEpoch ||
          mid.seatInstanceId !== startInstanceId ||
          (mid.state !== 'Human' && mid.state !== 'Paused')
        ) {
          throw new Error(
            `Handoff superseded while capturing post-handoff delta (state=${mid.state}, epoch=${mid.epoch})`,
          );
        }
        if (Array.isArray(obs.apps)) {
          const parsedApps = (obs.apps as VmAppInfo[]).filter(
            (a) => a && typeof a.name === 'string',
          );
          afterApps = parsedApps.map((a) => a.name);
          const active = parsedApps.find((a) => a.active);
          afterActiveApp = active ? active.name : null;
          this.activeApp = afterActiveApp;
          this.lastKnownApps = afterApps;
        }
        if (Array.isArray(obs.windows)) {
          changedWindows = (obs.windows as VmWindowInfo[])
            .filter((w) => w && w.isOnScreen && typeof w.ownerName === 'string')
            .slice(0, 12)
            .map((w) => {
              if (!w.title || SENSITIVE_WINDOW_APP_RE.test(w.ownerName)) {
                return w.ownerName;
              }
              return `${w.ownerName}: ${w.title}`;
            });
        }
        if (obs.privacyRedacted === true) {
          postPrivacyRedacted = true;
          privacyRedacted = true;
        }
        if (obs.focusedElement !== undefined) {
          const san = sanitizeFocusedElement(obs.focusedElement as VmFocusedElementSummary | null);
          afterFocused = san.focused;
          if (san.privacyRedacted) {
            postPrivacyRedacted = true;
            privacyRedacted = true;
          }
          this.lastFocusedElement = afterFocused;
        }
        if (Array.isArray(obs.textSnapshot)) {
          const sanText = sanitizeTextSnapshotItems(obs.textSnapshot as VmTextSnapshotItem[]);
          afterTextSnapshot = sanText.items;
          if (sanText.privacyRedacted) {
            postPrivacyRedacted = true;
            privacyRedacted = true;
          }
          this.lastTextSnapshot = afterTextSnapshot.map((item) => ({ ...item }));
        }
        this.lastPrivacyRedacted = postPrivacyRedacted;
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Handoff superseded')) {
          throw err;
        }
        // Never fail human handoff if guest agent is offline or slow
      }

      // Best-effort drain of Guest CGEventTap trajectory recorded during human takeover (Wave 4 #271).
      // Older Guest Agent binaries lacking `guest.drain_trajectory` degrade silently without blocking handoff.
      const drainedEvents = await this.drainGuestTrajectorySafe(2_000);
      const midDrain = this.getFloorSnapshot();
      if (
        midDrain.epoch !== startEpoch ||
        midDrain.seatInstanceId !== startInstanceId ||
        (midDrain.state !== 'Human' && midDrain.state !== 'Paused')
      ) {
        throw new Error(
          `Handoff superseded while capturing human demonstration (state=${midDrain.state}, epoch=${midDrain.epoch})`,
        );
      }
      if (drainedEvents.length > 0 && this.trajectoryStore.isRecordingEnabled()) {
        const recordedDemoSteps = this.trajectoryStore.recordGuestEvents(drainedEvents, {
          floorState: 'Human',
          handoffDrain: true,
          takeoverStartedAt: this.takeoverStartedAt > 0 ? this.takeoverStartedAt : undefined,
        });
        if (recordedDemoSteps.some((s) => s.privacyRedacted)) {
          privacyRedacted = true;
        }
      }
    }

    // Re-check floor epoch/instance/state after await before committing handoffToReconciling (#192 #2)
    const post = this.getFloorSnapshot();
    if (
      post.epoch !== startEpoch ||
      post.seatInstanceId !== startInstanceId ||
      (post.state !== 'Human' && post.state !== 'Paused')
    ) {
      throw new Error(
        `Handoff superseded before committing Reconciling (state=${post.state}, epoch=${post.epoch})`,
      );
    }

    const beforeSet = new Set(this.preTakeoverApps);
    const afterSet = new Set(afterApps);
    const changedApps: string[] = [];
    for (const a of afterApps) {
      if (!beforeSet.has(a)) changedApps.push(`+${a}`);
    }
    for (const a of this.preTakeoverApps) {
      if (!afterSet.has(a)) changedApps.push(`-${a}`);
    }

    const folderChanges = sanitizeFolderChangesForAgent(this.getFolderChanges());
    const totalFolderChangedCount = folderChanges.reduce((sum, item) => sum + item.changedCount, 0);
    const textDiff = diffVmTextSnapshots(
      this.preTakeoverTextSnapshot,
      afterTextSnapshot,
      folderChanges,
    );
    if (textDiff.privacyRedacted) {
      privacyRedacted = true;
    }

    const demoSince =
      this.takeoverStartedAt > 0
        ? Math.max(this.lastHandoffCompletedAt, this.takeoverStartedAt - 1_000)
        : this.lastHandoffCompletedAt;
    const demonstration = this.trajectoryStore.buildHumanDemonstration(demoSince, 24);
    if (demonstration.some((s) => s.privacyRedacted)) {
      privacyRedacted = true;
    }

    const summaryParts: string[] = [];
    if (afterActiveApp && afterActiveApp !== this.preTakeoverActiveApp) {
      summaryParts.push(
        this.preTakeoverActiveApp
          ? `前景应用 ${this.preTakeoverActiveApp} → ${afterActiveApp}`
          : `当前应用 ${afterActiveApp}`,
      );
    }
    if (demonstration.length > 0) {
      summaryParts.push(`人类示范 ${demonstration.length} 步`);
    }
    if (textDiff.textChanges.length > 0) {
      summaryParts.push(`界面文本改动 ${textDiff.textChanges.length} 处`);
    }
    if (changedApps.length > 0) {
      summaryParts.push(`应用变化: ${changedApps.slice(0, 4).join(', ')}`);
    }
    if (totalFolderChangedCount > 0) {
      summaryParts.push(`共享目录改动 ${totalFolderChangedCount} 处`);
    }
    const summary = summaryParts.length > 0 ? summaryParts.join('；') : '人类已完成接管并交还控制权';

    const capturedAt = Date.now();
    this.lastHandoffCompletedAt = capturedAt;
    const { snapshot } = this.arbiter.handoffToReconciling(VM_MACOS_SEAT_ID, {
      coverage: 'complete',
      changed: [],
      deleted: [],
      added: [],
      urlBefore: 'vm://macos',
      urlAfter: 'vm://macos',
      urlChanged: false,
      redactedCount: privacyRedacted ? 1 : 0,
      capturedAt,
    });

    const delta: VmHumanDelta = {
      deltaVersion: snapshot.pendingDeltaVersion!,
      seatId: VM_MACOS_SEAT_ID,
      seatInstanceId: snapshot.seatInstanceId,
      epoch: snapshot.epoch,
      capturedAt,
      summary,
      beforeActiveApp: this.preTakeoverActiveApp,
      afterActiveApp,
      changedApps,
      changedWindows,
      folderChanges,
      totalFolderChangedCount,
      beforeFocused: this.preTakeoverFocusedElement,
      afterFocused,
      textChanges: textDiff.textChanges,
      pinnedHumanEdits: textDiff.pinnedHumanEdits,
      ...(demonstration.length > 0 ? { demonstration } : {}),
      privacyRedacted,
    };
    this.pendingVmDelta = delta;
    if (Array.isArray(textDiff.pinnedHumanEdits) && textDiff.pinnedHumanEdits.length > 0) {
      for (const edit of textDiff.pinnedHumanEdits) {
        if (edit && !this.sessionPinnedHumanEdits.includes(edit)) {
          this.sessionPinnedHumanEdits.push(edit);
        }
      }
      if (this.sessionPinnedHumanEdits.length > MAX_PINNED_EDITS) {
        this.sessionPinnedHumanEdits = this.sessionPinnedHumanEdits.slice(-MAX_PINNED_EDITS);
      }
    }
    this.wakeHandbackWaiters('handback', delta, snapshot);
    this.notifyStateChange();
    return { snapshot, delta };
  }

  // ---- 5 Formal MCP Tool Handlers ----

  async vmStatus(principalId: string): Promise<VmAgentStatusResult> {
    this.requirePrincipal(principalId);
    const floor = this.getFloorSnapshot();
    const canObserve = floor.canAgentObserve;
    return {
      state: this.getVmState(),
      guestConnected: this.guestConnected,
      guestPermissions: { ...this.guestPermissions },
      ...(this.displaySize ? { displaySize: { ...this.displaySize } } : {}),
      activeApp: canObserve ? this.activeApp : null,
      sharedFolders: toSanitizedSharedFolderViews(this.getEnabledFolders()),
      floor,
      pendingDelta: canObserve ? this.pendingVmDelta : null,
      ...(canObserve
        ? {
            spatialFences: this.getSpatialFences(),
            activeDirectives: this.getSpatialDirectives(),
            membrane: this.getMembraneState(true),
            timeline: this.trajectoryStore.getPublicSummary(),
          }
        : {}),
    };
  }

  async vmObserve(
    principalId: string,
    params: VmObserveParams = {},
    agent?: AgentSessionIdentity,
  ): Promise<VmObserveResult> {
    const cleanAgent = sanitizeAgentSessionIdentity(agent);
    const badgePrefix = formatAgentBadgePrefix(cleanAgent);
    const lease = this.arbiter.checkObserveLease(VM_MACOS_SEAT_ID, principalId);
    if (!lease.allowed || !lease.snapshot) {
      throw new BatonPassIpcErrorResponse(
        lease.message ?? 'VM observation blocked',
        -32010,
        lease.code ?? 'OBSERVATION_BLOCKED',
        { snapshot: lease.snapshot, pendingDelta: null },
      );
    }

    if (this.getVmState() !== 'running') {
      throw new BatonPassIpcErrorResponse(
        `Isolated macOS VM is not running (state=${this.getVmState()})`,
        -32010,
        'VM_UNAVAILABLE',
        { snapshot: lease.snapshot },
      );
    }
    if (!this.guestConnected) {
      throw new BatonPassIpcErrorResponse(
        'BatonPass Guest Agent is not connected on AF_VSOCK 52910. Inside virtual macOS, open Finder -> My Shared Files -> BatonPass Tools -> double-click "Install BatonPass Agent.command".',
        -32010,
        'GUEST_DISCONNECTED',
        { snapshot: lease.snapshot },
      );
    }

    const requestedAckRewindId =
      typeof params.ackRewindId === 'string' && params.ackRewindId.trim().length > 0
        ? params.ackRewindId.trim()
        : null;

    // P1-4 / Codex Appendix B: NEVER allow empty `want: []` observe to blindly clear a pending timeline rewind!
    // Agent must observe at least one live Guest channel (e.g. `want: ['focused']` or `['screenshot','focused']`).
    if (Array.isArray(params.want) && params.want.length === 0) {
      if (requestedAckRewindId) {
        throw new BatonPassIpcErrorResponse(
          'Cannot acknowledge a timeline rewind with empty want=[]; observe at least one live channel (e.g. want=["focused"]) before acknowledging ackRewindId',
          -32010,
          'REWIND_DIRECTIVE_PENDING',
          {
            snapshot: lease.snapshot,
            pendingRewind: this.trajectoryStore.getPendingRewind(),
          },
        );
      }
      if (Array.isArray(params.ackDirectiveIds) && params.ackDirectiveIds.length > 0) {
        this.ackDirectivesById(params.ackDirectiveIds);
      }
      if (Array.isArray(params.ackDropIds) && params.ackDropIds.length > 0) {
        this.ackMembraneDropsById(params.ackDropIds);
      }
      if (Array.isArray(params.ackCoEditIds) && params.ackCoEditIds.length > 0) {
        this.ackCoEditDiffsById(params.ackCoEditIds);
      }
      return {
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot.seatInstanceId,
        epoch: lease.snapshot.epoch,
        state: lease.snapshot.state,
        ...(this.displaySize ? { displaySize: { ...this.displaySize } } : {}),
        pendingDelta: this.pendingVmDelta,
        spatialFences: this.getSpatialFences(),
        activeDirectives: this.getSpatialDirectives(),
        membrane: this.getMembraneState(true),
        timeline: this.trajectoryStore.getPublicSummary(),
      };
    }

    const wantRaw = Array.isArray(params.want) && params.want.length > 0
      ? params.want
      : (['screenshot', 'windows', 'apps', 'focused'] as VmObserveChannel[]);
    // Always include lightweight read-only 'focused' when probing guest so pre-takeover semantic VmHumanDelta is primed (#211)
    const want = [...new Set([...wantRaw.filter((c) => VALID_OBSERVE_CHANNELS.has(c)), 'focused' as VmObserveChannel])];
    const maxWidth =
      typeof params.maxWidth === 'number' && Number.isFinite(params.maxWidth)
        ? Math.max(MIN_MAX_WIDTH, Math.min(MAX_MAX_WIDTH, Math.round(params.maxWidth)))
        : DEFAULT_MAX_WIDTH;

    const startEpoch = lease.snapshot.epoch;
    const startInstanceId = lease.snapshot.seatInstanceId;
    const startWorkspaceRevision = this.trajectoryStore.getWorkspaceRevision();
    const obsActId = this.pushActivity('active', '观察虚拟桌面');
    this.emitVisibleOverlay({
      kind: 'observe',
      badge: `${badgePrefix} · 观察虚拟桌面`,
    });

    let raw: Record<string, unknown>;
    try {
      raw = await this.callGuest('guest.observe', { want, maxWidth }, 15_000);
    } catch (err) {
      const mapped = classifyGuestRpcError(err);
      this.updateActivity(obsActId, 'error', `观察失败 (${mapped.code})`);
      this.emitVisibleOverlay({
        kind: 'observe',
        badge: `${badgePrefix} · 观察失败 (${mapped.code})`,
      });
      throw new BatonPassIpcErrorResponse(mapped.message, -32010, mapped.code, {
        snapshot: this.getFloorSnapshot(),
      });
    }

    // Post-RPC privacy & generation double-check: discard screenshot/AX/windows if Human took over or workspace rewound mid-capture!
    const postLease = this.arbiter.checkObserveLease(VM_MACOS_SEAT_ID, principalId);
    const postWorkspaceRevision = this.trajectoryStore.getWorkspaceRevision();
    if (
      !postLease.allowed ||
      !postLease.snapshot ||
      postLease.snapshot.epoch !== startEpoch ||
      postLease.snapshot.seatInstanceId !== startInstanceId ||
      postWorkspaceRevision !== startWorkspaceRevision
    ) {
      const abortCode: VmAgentErrorCode = !postLease.allowed
        ? (postLease.code ?? 'OBSERVATION_BLOCKED')
        : postWorkspaceRevision !== startWorkspaceRevision
          ? 'REWIND_DIRECTIVE_PENDING'
          : 'OBSERVATION_BLOCKED';
      throw new BatonPassIpcErrorResponse(
        'VM observation aborted: floor state, epoch, or workspace revision changed during capture',
        -32010,
        abortCode,
        { snapshot: postLease.snapshot ?? this.getFloorSnapshot(), pendingDelta: null },
      );
    }

    if (Array.isArray(params.ackDirectiveIds) && params.ackDirectiveIds.length > 0) {
      this.ackDirectivesById(params.ackDirectiveIds);
    }
    if (Array.isArray(params.ackDropIds) && params.ackDropIds.length > 0) {
      this.ackMembraneDropsById(params.ackDropIds);
    }
    if (Array.isArray(params.ackCoEditIds) && params.ackCoEditIds.length > 0) {
      this.ackCoEditDiffsById(params.ackCoEditIds);
    }
    if (requestedAckRewindId && !this.rewindInProgress && !this.isRecoveryRequired()) {
      this.ackRewindById(requestedAckRewindId);
    }

    if (raw.displaySize && typeof raw.displaySize === 'object') {
      const ds = raw.displaySize as VmDisplaySize;
      if (typeof ds.width === 'number' && typeof ds.height === 'number' && ds.width > 0 && ds.height > 0) {
        this.displaySize = {
          width: Math.round(ds.width),
          height: Math.round(ds.height),
          scale: typeof ds.scale === 'number' && ds.scale > 0 ? ds.scale : 1,
        };
      }
    }
    if (Array.isArray(raw.apps)) {
      const apps = (raw.apps as VmAppInfo[]).filter((a) => a && typeof a.name === 'string');
      this.lastKnownApps = apps.map((a) => a.name);
      const active = apps.find((a) => a.active);
      this.activeApp = active ? active.name : null;
    }

    let focusedElement: VmFocusedElementSummary | null | undefined;
    let privacyRedacted: boolean | undefined =
      typeof raw.privacyRedacted === 'boolean' ? raw.privacyRedacted : undefined;
    if (raw.focusedElement !== undefined) {
      const san = sanitizeFocusedElement(raw.focusedElement as VmFocusedElementSummary | null);
      focusedElement = san.focused;
      if (san.privacyRedacted) privacyRedacted = true;
      this.lastFocusedElement = san.focused;
    }
    let textSnapshot: VmTextSnapshotItem[] | undefined;
    if (Array.isArray(raw.textSnapshot)) {
      const sanText = sanitizeTextSnapshotItems(raw.textSnapshot as VmTextSnapshotItem[]);
      textSnapshot = sanText.items;
      if (sanText.privacyRedacted) privacyRedacted = true;
      this.lastTextSnapshot = textSnapshot.map((item) => ({ ...item }));
    }
    this.lastPrivacyRedacted = Boolean(privacyRedacted);

    this.updateActivity(obsActId, 'done', '观察虚拟桌面');
    this.emitVisibleOverlay({
      kind: 'observe',
      badge: `${badgePrefix} · 已观察虚拟桌面`,
    });

    const result: VmObserveResult = {
      seatId: VM_MACOS_SEAT_ID,
      seatInstanceId: postLease.snapshot.seatInstanceId,
      epoch: postLease.snapshot.epoch,
      state: postLease.snapshot.state,
      ...(this.displaySize ? { displaySize: { ...this.displaySize } } : {}),
      ...(raw.screenshot && typeof raw.screenshot === 'object'
        ? { screenshot: raw.screenshot as VmScreenshotInfo }
        : {}),
      ...(Array.isArray(raw.windows) ? { windows: raw.windows as VmWindowInfo[] } : {}),
      ...(Array.isArray(raw.apps) ? { apps: raw.apps as VmAppInfo[] } : {}),
      ...(raw.ax && typeof raw.ax === 'object'
        ? {
            ax: raw.ax as {
              appName?: string | null;
              bundleId?: string | null;
              nodes: VmAxNode[];
              truncated: boolean;
              redactedCount: number;
              permissionMissing?: boolean;
              note?: string;
            },
          }
        : {}),
      ...(focusedElement !== undefined ? { focusedElement } : {}),
      ...(textSnapshot !== undefined ? { textSnapshot } : {}),
      ...(privacyRedacted !== undefined ? { privacyRedacted } : {}),
      pendingDelta: this.pendingVmDelta,
      spatialFences: this.getSpatialFences(),
      activeDirectives: this.getSpatialDirectives(),
      membrane: this.getMembraneState(true),
      timeline: this.trajectoryStore.getPublicSummary(),
    };
    return result;
  }

  async vmAct(
    principalId: string,
    params: VmActParams,
    agent?: AgentSessionIdentity,
  ): Promise<VmActResult> {
    const cleanAgent = sanitizeAgentSessionIdentity(agent);
    const badgePrefix = formatAgentBadgePrefix(cleanAgent);
    const lease = this.arbiter.checkActLease(
      VM_MACOS_SEAT_ID,
      principalId,
      params.epoch,
      params.seatInstanceId,
    );
    if (!lease.allowed || !lease.snapshot) {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot?.seatInstanceId,
        epoch: lease.snapshot?.epoch ?? params.epoch,
        idempotencyKey: params.idempotencyKey,
        code: lease.code ?? 'FLOOR_PREEMPTED',
        message: lease.message ?? 'VM write lease rejected',
        snapshot: lease.snapshot,
        pendingDelta: lease.snapshot?.canAgentObserve ? this.pendingVmDelta : null,
      };
    }

    if (this.getVmState() !== 'running') {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot.seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'VM_UNAVAILABLE',
        message: `Isolated macOS VM is not running (state=${this.getVmState()})`,
        snapshot: lease.snapshot,
      };
    }
    if (!this.guestConnected) {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot.seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'GUEST_DISCONNECTED',
        message: 'BatonPass Guest Agent is not connected on AF_VSOCK 52910',
        snapshot: lease.snapshot,
      };
    }

    const validationErr = this.validateActAction(params.action);
    if (validationErr) {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot.seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'INVALID_TARGET',
        message: validationErr,
        snapshot: lease.snapshot,
      };
    }

    // P0-2/P0-3 Persistent recovery lock hard gate BEFORE reserveInFlight / hover / preview / AF_VSOCK
    if (this.isRecoveryRequired()) {
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'RECOVERY_REQUIRED',
        message:
          this.recoveryReason ??
          'Workspace restore requires human recovery acknowledgment before Agent writes can resume',
        snapshot: snap,
        pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
      };
    }

    // Wave 4 Synchronized Memory Rewind hard gate BEFORE reserveInFlight / hover / preview / AF_VSOCK (#271/#280)
    if (this.rewindInProgress) {
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'REWIND_DIRECTIVE_PENDING',
        message: 'Timeline rewind is currently in progress; wait until rewind completes and acknowledge pendingRewind.rewindId',
        pendingRewind: this.trajectoryStore.getPendingRewind(),
        snapshot: snap,
        pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
      };
    }
    if (params.workspaceRevision !== undefined) {
      const currentRev = this.trajectoryStore.getWorkspaceRevision();
      if (
        typeof params.workspaceRevision !== 'number' ||
        !Number.isFinite(params.workspaceRevision) ||
        Math.floor(params.workspaceRevision) !== currentRev
      ) {
        const snap = this.getFloorSnapshot();
        const pending = this.trajectoryStore.getPendingRewind();
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: snap.seatInstanceId,
          epoch: snap.epoch,
          idempotencyKey: params.idempotencyKey,
          code: pending ? 'REWIND_DIRECTIVE_PENDING' : 'FLOOR_PREEMPTED',
          message: `Stale workspaceRevision (${String(params.workspaceRevision)} !== current ${currentRev}); re-observe workspace before acting`,
          ...(pending ? { pendingRewind: pending } : {}),
          snapshot: snap,
          pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
    }
    if (typeof params.ackRewindId === 'string' && params.ackRewindId.trim().length > 0) {
      this.ackRewindById(params.ackRewindId);
    }
    const initialPendingRewind = this.trajectoryStore.getPendingRewind();
    if (initialPendingRewind) {
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'REWIND_DIRECTIVE_PENDING',
        message: initialPendingRewind.instruction
          ? `Timeline rewound to "${initialPendingRewind.targetLabel}": ${initialPendingRewind.instruction} (acknowledge via ackRewindId="${initialPendingRewind.rewindId}")`
          : `Timeline rewound to "${initialPendingRewind.targetLabel}" (acknowledge via ackRewindId="${initialPendingRewind.rewindId}")`,
        pendingRewind: initialPendingRewind,
        snapshot: snap,
        pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
      };
    }

    const seatInstanceId = lease.snapshot.seatInstanceId;
    const idem = this.actIdem.reserveInFlight(
      principalId,
      VM_MACOS_SEAT_ID,
      seatInstanceId,
      params.idempotencyKey,
      {
        tool: 'vm.act',
        action: params.action,
      },
    );
    if (idem.kind === 'replay') {
      return idem.result;
    }
    if (idem.kind === 'conflict' || idem.kind === 'in_flight') {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'IDEMPOTENCY_CONFLICT',
        message: idem.message,
        snapshot: lease.snapshot,
      };
    }

    const payloadHash = idem.payloadHash;
    const subtitle = formatVmActionSubtitle(params.action);
    const coords = this.computeActOverlayCoords(params.action);
    const actOverlayKind: VmAgentOverlayKind =
      params.action.kind === 'wait' ? 'observe' : params.action.kind;
    const liveActionId = `act_${crypto.randomUUID().slice(0, 8)}`;
    const liveActionStartedAt = Date.now();
    let actEntryId: number | null = null;
    let previewShown = false;
    let guiDecision: 'ALLOW' | 'HOLD' | undefined;
    let guiRisk: VmGuiRiskAssessment | undefined;
    let approvalTxId: string | undefined;
    let probedClickMeta: {
      appName?: string | null;
      role?: string;
      label?: string;
      privacyRedacted?: boolean;
    } | null = null;
    const clearGhostPreviewIfShown = (badgeText: string) => {
      if (!previewShown) return;
      previewShown = false;
      this.emitVisibleOverlay({
        ...coords,
        preview: false,
        spotlight: false,
        pulse: false,
        doublePulse: false,
        kind: actOverlayKind,
        badge: badgeText,
      });
    };
    this.setAgentActionText(subtitle);
    try {
      // 0a. Wave 2 Sketch-to-Steer: acknowledge requested directive IDs, then enforce pending human directives BEFORE any hover/preview/AF_VSOCK (#225)
      if (Array.isArray(params.ackDirectiveIds) && params.ackDirectiveIds.length > 0) {
        this.ackDirectivesById(params.ackDirectiveIds);
      }
      const pendingDirectives = this.getPendingSpatialDirectives();
      if (pendingDirectives.length > 0) {
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        const snap = this.getFloorSnapshot();
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: snap.seatInstanceId,
          epoch: snap.epoch,
          idempotencyKey: params.idempotencyKey,
          code: 'HUMAN_DIRECTIVE_PENDING',
          message: `Pending human spatial directive(s): ${pendingDirectives.map((d) => d.instruction).join(' | ')}`,
          directives: pendingDirectives,
          snapshot: snap,
          pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
        };
      }

      // 0b. Wave 2 Visual Geofence: deterministic host-side hard block BEFORE hover/preview/probe/AF_VSOCK (#225)
      const initialFenceCheck = this.evaluateSpatialGeofence(
        params.action,
        this.spatialFences,
        this.displaySize,
      );
      if (!initialFenceCheck.allowed) {
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        this.notifySpatialFenceBlocked(initialFenceCheck);
        const snap = this.getFloorSnapshot();
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: snap.seatInstanceId,
          epoch: snap.epoch,
          idempotencyKey: params.idempotencyKey,
          code: 'SPATIAL_FENCE_BLOCKED',
          message: initialFenceCheck.reason,
          geofence: initialFenceCheck,
          snapshot: snap,
          pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
        };
      }

      // 1. Hover soft-brake gate for interactive actions (#211 Direction 2)
      if (params.action.kind !== 'wait') {
        const brake = await this.waitForHoverBrakeClear(
          principalId,
          params.epoch,
          params.seatInstanceId,
        );
        if (!brake.ok) {
          this.actIdem.abortInFlight(
            principalId,
            VM_MACOS_SEAT_ID,
            seatInstanceId,
            params.idempotencyKey,
            payloadHash,
          );
          return {
            ok: false,
            seatId: VM_MACOS_SEAT_ID,
            seatInstanceId: brake.snapshot?.seatInstanceId,
            epoch: brake.snapshot?.epoch ?? params.epoch,
            idempotencyKey: params.idempotencyKey,
            code: brake.code,
            message: brake.message,
            snapshot: brake.snapshot,
            pendingDelta: brake.snapshot?.canAgentObserve ? this.pendingVmDelta : null,
          };
        }
      }

      // 2. 200ms interruptible ghost preview before landing clicks/drags (#211 Direction 2 / Stage 5B #310)
      if (
        params.action.kind === 'click' ||
        params.action.kind === 'double_click' ||
        params.action.kind === 'drag'
      ) {
        if (this.ghostPreviewMs > 0) {
          previewShown = true;
          this.updateLiveActionPhase(
            liveActionId,
            'preview',
            params.action.kind,
            subtitle,
            liveActionStartedAt,
            { cancellable: true, ...(cleanAgent ? { agent: cleanAgent } : {}) },
          );
          this.emitVisibleOverlay({
            ...coords,
            preview: true,
            pulse: false,
            doublePulse: false,
            kind: actOverlayKind,
            actionPhase: 'preview',
            badge: cleanAgent ? `${badgePrefix} 预告 · ${subtitle}` : `预告 · ${subtitle}`,
          });
          const previewOutcome = await this.sleepInterruptible(this.ghostPreviewMs);
          if (previewOutcome === 'takeover') {
            previewShown = false;
            this.updateLiveActionPhase(
              liveActionId,
              'interrupted',
              params.action.kind,
              subtitle,
              liveActionStartedAt,
              { cancellable: false, autoClearMs: 1_500, ...(cleanAgent ? { agent: cleanAgent } : {}) },
            );
            this.actIdem.abortInFlight(
              principalId,
              VM_MACOS_SEAT_ID,
              seatInstanceId,
              params.idempotencyKey,
              payloadHash,
            );
            const snap = this.getFloorSnapshot();
            return {
              ok: false,
              seatId: VM_MACOS_SEAT_ID,
              seatInstanceId: snap.seatInstanceId,
              epoch: snap.epoch,
              idempotencyKey: params.idempotencyKey,
              code: 'HUMAN_TAKEOVER_ACTIVE',
              message: 'Human took over during action ghost preview',
              snapshot: snap,
              pendingDelta: null,
            };
          }
          if (previewOutcome === 'stopped') {
            previewShown = false;
            this.updateLiveActionPhase(
              liveActionId,
              'interrupted',
              params.action.kind,
              subtitle,
              liveActionStartedAt,
              { cancellable: false, autoClearMs: 1_500 },
            );
            this.actIdem.abortInFlight(
              principalId,
              VM_MACOS_SEAT_ID,
              seatInstanceId,
              params.idempotencyKey,
              payloadHash,
            );
            const snap = this.getFloorSnapshot();
            return {
              ok: false,
              seatId: VM_MACOS_SEAT_ID,
              seatInstanceId: snap.seatInstanceId,
              epoch: snap.epoch,
              idempotencyKey: params.idempotencyKey,
              code: 'SEAT_PAUSED',
              message: 'VM paused or stopped during action ghost preview',
              snapshot: snap,
            };
          }
          if (previewOutcome === 'hover_brake') {
            const brakeAfterPreview = await this.waitForHoverBrakeClear(
              principalId,
              params.epoch,
              params.seatInstanceId,
            );
            if (!brakeAfterPreview.ok) {
              this.updateLiveActionPhase(
                liveActionId,
                'interrupted',
                params.action.kind,
                subtitle,
                liveActionStartedAt,
                { cancellable: false, autoClearMs: 1_500 },
              );
              clearGhostPreviewIfShown(`Agent · ${subtitle} 已取消`);
              this.actIdem.abortInFlight(
                principalId,
                VM_MACOS_SEAT_ID,
                seatInstanceId,
                params.idempotencyKey,
                payloadHash,
              );
              return {
                ok: false,
                seatId: VM_MACOS_SEAT_ID,
                seatInstanceId: brakeAfterPreview.snapshot?.seatInstanceId,
                epoch: brakeAfterPreview.snapshot?.epoch ?? params.epoch,
                idempotencyKey: params.idempotencyKey,
                code: brakeAfterPreview.code,
                message: brakeAfterPreview.message,
                snapshot: brakeAfterPreview.snapshot,
                pendingDelta: brakeAfterPreview.snapshot?.canAgentObserve
                  ? this.pendingVmDelta
                  : null,
              };
            }
          }
        }
      }

      // 3. Stage A Native macOS Pre-Click Probe + Spotlight Micro-Approval (#211 Shortcoming 2 + Direction 2)
      if (params.action.kind === 'click' || params.action.kind === 'double_click') {
        const probe = await this.probeGuestPointSafe(params.action.x, params.action.y);

        // Re-check lease right after async probe_point RPC
        const postProbeLease = this.arbiter.checkActLease(
          VM_MACOS_SEAT_ID,
          principalId,
          params.epoch,
          params.seatInstanceId,
        );
        if (!postProbeLease.allowed || !postProbeLease.snapshot) {
          clearGhostPreviewIfShown(`Agent · ${subtitle} 已中止`);
          this.actIdem.abortInFlight(
            principalId,
            VM_MACOS_SEAT_ID,
            seatInstanceId,
            params.idempotencyKey,
            payloadHash,
          );
          const code: VmAgentErrorCode =
            postProbeLease.code === 'HUMAN_ACTIVE' || postProbeLease.code === 'TAKING_OVER'
              ? 'HUMAN_TAKEOVER_ACTIVE'
              : (postProbeLease.code ?? 'FLOOR_PREEMPTED');
          return {
            ok: false,
            seatId: VM_MACOS_SEAT_ID,
            seatInstanceId: postProbeLease.snapshot?.seatInstanceId,
            epoch: postProbeLease.snapshot?.epoch ?? params.epoch,
            idempotencyKey: params.idempotencyKey,
            code,
            message: postProbeLease.message ?? 'VM write lease revoked during click probe',
            snapshot: postProbeLease.snapshot,
            pendingDelta: postProbeLease.snapshot?.canAgentObserve ? this.pendingVmDelta : null,
          };
        }

        if (probe && (probe.found || probe.isPasswordField === true)) {
          const probeSensitive =
            probe.isPasswordField === true ||
            /AXSecureTextField/i.test(probe.role || '') ||
            Boolean(probe.appName && SENSITIVE_WINDOW_APP_RE.test(probe.appName)) ||
            Boolean(probe.label && SENSITIVE_TEXT_CONTROL_RE.test(probe.label)) ||
            Boolean(probe.title && SENSITIVE_TEXT_CONTROL_RE.test(probe.title));
          probedClickMeta = {
            appName: probe.appName,
            role: probe.role,
            label: probeSensitive ? undefined : (probe.label || probe.title || undefined),
            privacyRedacted: probeSensitive,
          };
          guiRisk = this.assessGuiClickRisk(probe);
          guiDecision = guiRisk.decision;
          if (guiRisk.decision === 'HOLD') {
            // Clear any hover soft-brake that arrived concurrently during async probe_point (#218)
            if (this.hoverBrakeActive) {
              this.hoverBrakeActive = false;
              this.wakeHoverBrakeWaiters('cleared');
            }
            previewShown = false;
            const targetRect = normalizeOverlayRect(
              guiRisk.bounds ?? probe.bounds,
              this.displaySize,
            );
            const controlDesc = sanitizeOverlayText(
              guiRisk.controlLabel || probe.label || probe.title || subtitle,
              48,
            );
            actEntryId = this.pushActivity('hold', `待确认点击: ${controlDesc}`);
            this.updateLiveActionPhase(
              liveActionId,
              'preview',
              params.action.kind,
              `待确认点击: ${controlDesc}`,
              liveActionStartedAt,
              {
                cancellable: true,
                appName: guiRisk.appName ?? probe.appName ?? this.activeApp,
                ...(cleanAgent ? { agent: cleanAgent } : {}),
              },
            );
            this.emitVisibleOverlay({
              ...coords,
              preview: false,
              hoverBrake: false,
              spotlight: true,
              ...(targetRect ? { targetRect } : {}),
              kind: 'hold',
              actionPhase: 'preview',
              badge: cleanAgent
                ? `⛨ ${badgePrefix} 待确认点击 · ${controlDesc}`
                : `⛨ 待确认点击 · ${controlDesc}`,
            });

            let resolveOutcome!: (outcome: HoldReleaseOutcome) => void;
            const outcomePromise = new Promise<HoldReleaseOutcome>((resolve) => {
              resolveOutcome = resolve;
            });

            const created = this.approvalManager.hold(
              {
                principalId,
                seatId: VM_MACOS_SEAT_ID,
                seatInstanceId,
                epoch: postProbeLease.snapshot.epoch,
                docGen: postProbeLease.snapshot.docGen,
                policyVersion: VM_GUI_CLICK_POLICY_VERSION,
                target: {
                  url: 'vm://macos/gui/click',
                  origin: 'vm://macos',
                  pathname: '/gui/click',
                  method: 'GUI_CLICK',
                  operationId: 'vm.gui_click',
                },
                businessFields: {
                  appName: sanitizeOverlayText(guiRisk.appName ?? probe.appName ?? '(unknown)', 64),
                  controlLabel: controlDesc,
                  role: probe.role || 'AXUnknown',
                  coordinates: `(${Math.round(params.action.x)}, ${Math.round(params.action.y)})`,
                  riskLevel: guiRisk.riskLevel,
                  ruleId: guiRisk.ruleId,
                  reason: sanitizeOverlayText(guiRisk.reason, 120),
                },
                summaryText: `vm.act click: ${controlDesc}`,
                idempotencyKey: params.idempotencyKey,
                timeoutMs: this.holdTimeoutMs,
              },
              (outcome) => resolveOutcome(outcome),
            );
            approvalTxId = created.transaction.txId;

            const outcome = await outcomePromise;
            if (!outcome.allow) {
              this.actIdem.abortInFlight(
                principalId,
                VM_MACOS_SEAT_ID,
                seatInstanceId,
                params.idempotencyKey,
                payloadHash,
              );
              const code: VmAgentErrorCode =
                outcome.status === 'rejected'
                  ? 'APPROVAL_DENIED'
                  : outcome.status === 'timeout'
                    ? 'APPROVAL_TIMEOUT'
                    : outcome.reason === 'human_takeover'
                      ? 'APPROVAL_CANCELLED_TAKEOVER'
                      : 'APPROVAL_CANCELLED';
              const snap = this.getFloorSnapshot();
              this.updateLiveActionPhase(
                liveActionId,
                'interrupted',
                params.action.kind,
                `点击未批准: ${controlDesc}`,
                liveActionStartedAt,
                { cancellable: false, autoClearMs: 1_500, ...(cleanAgent ? { agent: cleanAgent } : {}) },
              );
              if (snap.canAgentObserve) {
                if (actEntryId !== null) {
                  this.updateActivity(actEntryId, 'error', `点击未批准: ${controlDesc}`);
                }
                this.emitVisibleOverlay({
                  ...coords,
                  spotlight: false,
                  kind: 'hold',
                  actionPhase: 'interrupted',
                  badge: `✕ 点击未批准 · ${controlDesc}`,
                });
              }
              return {
                ok: false,
                seatId: VM_MACOS_SEAT_ID,
                seatInstanceId: snap.seatInstanceId,
                epoch: snap.epoch,
                idempotencyKey: params.idempotencyKey,
                decision: 'HOLD',
                risk: guiRisk,
                approvalTxId,
                code,
                message: `GUI click approval ${outcome.status} (${outcome.reason})`,
                snapshot: snap,
                pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
              };
            }

            // Clear spotlight immediately after human approval and re-check hover brake & lease
            this.emitVisibleOverlay({
              ...coords,
              spotlight: false,
              kind: actOverlayKind,
              badge: `${badgePrefix} · 已批准点击 ${controlDesc}`,
            });
            const brakeAfterApprove = await this.waitForHoverBrakeClear(
              principalId,
              params.epoch,
              params.seatInstanceId,
            );
            if (!brakeAfterApprove.ok) {
              this.actIdem.abortInFlight(
                principalId,
                VM_MACOS_SEAT_ID,
                seatInstanceId,
                params.idempotencyKey,
                payloadHash,
              );
              return {
                ok: false,
                seatId: VM_MACOS_SEAT_ID,
                seatInstanceId: brakeAfterApprove.snapshot?.seatInstanceId,
                epoch: brakeAfterApprove.snapshot?.epoch ?? params.epoch,
                idempotencyKey: params.idempotencyKey,
                decision: 'HOLD',
                risk: guiRisk,
                approvalTxId,
                code: brakeAfterApprove.code,
                message: brakeAfterApprove.message,
                snapshot: brakeAfterApprove.snapshot,
                pendingDelta: brakeAfterApprove.snapshot?.canAgentObserve
                  ? this.pendingVmDelta
                  : null,
              };
            }
          }
        }
      }

      // 4. Pre-dispatch lease & connection re-check
      const pre = this.arbiter.checkActLease(
        VM_MACOS_SEAT_ID,
        principalId,
        params.epoch,
        params.seatInstanceId,
      );
      if (!pre.allowed || !pre.snapshot) {
        clearGhostPreviewIfShown(`Agent · ${subtitle} 已中止`);
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: pre.snapshot?.seatInstanceId,
          epoch: pre.snapshot?.epoch ?? params.epoch,
          idempotencyKey: params.idempotencyKey,
          ...(guiDecision ? { decision: guiDecision } : {}),
          ...(guiRisk ? { risk: guiRisk } : {}),
          ...(approvalTxId ? { approvalTxId } : {}),
          code: pre.code ?? 'FLOOR_PREEMPTED',
          message: pre.message ?? 'VM write lease revoked before dispatch',
          snapshot: pre.snapshot,
          pendingDelta: pre.snapshot?.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
      if (this.getVmState() !== 'running' || !this.guestConnected) {
        clearGhostPreviewIfShown(`Agent · ${subtitle} 已中止`);
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: pre.snapshot.seatInstanceId,
          epoch: pre.snapshot.epoch,
          idempotencyKey: params.idempotencyKey,
          ...(guiDecision ? { decision: guiDecision } : {}),
          ...(guiRisk ? { risk: guiRisk } : {}),
          ...(approvalTxId ? { approvalTxId } : {}),
          code: this.getVmState() !== 'running' ? 'VM_UNAVAILABLE' : 'GUEST_DISCONNECTED',
          message: 'VM or Guest Agent disconnected before action dispatch',
          snapshot: pre.snapshot,
        };
      }

      // 4b. Anti-TOCTOU pre-dispatch re-check: catch any Recovery lock, Rewind, workspaceRevision bump, Steer directive, or Red/Green fence added during preview/brake/HOLD (#225/#271/#280/P0-4)
      if (this.isRecoveryRequired()) {
        if (approvalTxId) {
          this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
        }
        clearGhostPreviewIfShown('⛔ 工作区需恢复核对');
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: pre.snapshot.seatInstanceId,
          epoch: pre.snapshot.epoch,
          idempotencyKey: params.idempotencyKey,
          ...(guiDecision ? { decision: guiDecision } : {}),
          ...(guiRisk ? { risk: guiRisk } : {}),
          ...(approvalTxId ? { approvalTxId } : {}),
          code: 'RECOVERY_REQUIRED',
          message:
            this.recoveryReason ??
            'Workspace restore requires human recovery acknowledgment before Agent writes can resume',
          snapshot: pre.snapshot,
          pendingDelta: pre.snapshot.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
      const preDispatchRewind = this.trajectoryStore.getPendingRewind();
      if (this.rewindInProgress || preDispatchRewind) {
        if (approvalTxId) {
          this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
        }
        clearGhostPreviewIfShown('↺ 时间轴已倒带，请确认新思路');
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: pre.snapshot.seatInstanceId,
          epoch: pre.snapshot.epoch,
          idempotencyKey: params.idempotencyKey,
          ...(guiDecision ? { decision: guiDecision } : {}),
          ...(guiRisk ? { risk: guiRisk } : {}),
          ...(approvalTxId ? { approvalTxId } : {}),
          code: 'REWIND_DIRECTIVE_PENDING',
          message: preDispatchRewind
            ? preDispatchRewind.instruction
              ? `Timeline rewound to "${preDispatchRewind.targetLabel}": ${preDispatchRewind.instruction} (acknowledge via ackRewindId="${preDispatchRewind.rewindId}")`
              : `Timeline rewound to "${preDispatchRewind.targetLabel}" (acknowledge via ackRewindId="${preDispatchRewind.rewindId}")`
            : 'Timeline rewind is currently in progress; wait until rewind completes and acknowledge pendingRewind.rewindId',
          pendingRewind: preDispatchRewind,
          snapshot: pre.snapshot,
          pendingDelta: pre.snapshot.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
      const reqWorkspaceRevision = this.trajectoryStore.getWorkspaceRevision();
      if (
        params.workspaceRevision !== undefined &&
        Math.floor(params.workspaceRevision) !== reqWorkspaceRevision
      ) {
        if (approvalTxId) {
          this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
        }
        clearGhostPreviewIfShown('↺ 工作区版本已变化');
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: pre.snapshot.seatInstanceId,
          epoch: pre.snapshot.epoch,
          idempotencyKey: params.idempotencyKey,
          ...(guiDecision ? { decision: guiDecision } : {}),
          ...(guiRisk ? { risk: guiRisk } : {}),
          ...(approvalTxId ? { approvalTxId } : {}),
          code: 'FLOOR_PREEMPTED',
          message: `Stale workspaceRevision (${String(params.workspaceRevision)} !== current ${reqWorkspaceRevision}) before dispatch`,
          snapshot: pre.snapshot,
          pendingDelta: pre.snapshot.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
      const preDispatchDirectives = this.getPendingSpatialDirectives();
      if (preDispatchDirectives.length > 0) {
        if (approvalTxId) {
          this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
        }
        clearGhostPreviewIfShown(`Agent · 收到新空间指引`);
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: pre.snapshot.seatInstanceId,
          epoch: pre.snapshot.epoch,
          idempotencyKey: params.idempotencyKey,
          ...(guiDecision ? { decision: guiDecision } : {}),
          ...(guiRisk ? { risk: guiRisk } : {}),
          ...(approvalTxId ? { approvalTxId } : {}),
          code: 'HUMAN_DIRECTIVE_PENDING',
          message: `Pending human spatial directive(s): ${preDispatchDirectives.map((d) => d.instruction).join(' | ')}`,
          directives: preDispatchDirectives,
          snapshot: pre.snapshot,
          pendingDelta: pre.snapshot.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
      const preDispatchFence = this.evaluateSpatialGeofence(
        params.action,
        this.spatialFences,
        this.displaySize,
      );
      if (!preDispatchFence.allowed) {
        if (approvalTxId) {
          this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
        }
        clearGhostPreviewIfShown(`⛔ 电子围栏拦截`);
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        this.notifySpatialFenceBlocked(preDispatchFence);
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: pre.snapshot.seatInstanceId,
          epoch: pre.snapshot.epoch,
          idempotencyKey: params.idempotencyKey,
          ...(guiDecision ? { decision: guiDecision } : {}),
          ...(guiRisk ? { risk: guiRisk } : {}),
          ...(approvalTxId ? { approvalTxId } : {}),
          code: 'SPATIAL_FENCE_BLOCKED',
          message: preDispatchFence.reason,
          geofence: preDispatchFence,
          snapshot: pre.snapshot,
          pendingDelta: pre.snapshot.canAgentObserve ? this.pendingVmDelta : null,
        };
      }

      if (actEntryId !== null) {
        this.updateActivity(actEntryId, 'active', subtitle);
      } else {
        actEntryId = this.pushActivity('active', subtitle);
      }
      previewShown = false;
      this.updateLiveActionPhase(
        liveActionId,
        'dispatched',
        params.action.kind,
        subtitle,
        liveActionStartedAt,
        { cancellable: false, ...(cleanAgent ? { agent: cleanAgent } : {}) },
      );
      this.emitVisibleOverlay({
        ...coords,
        preview: false,
        spotlight: false,
        pulse: params.action.kind === 'click',
        doublePulse: params.action.kind === 'double_click',
        kind: actOverlayKind,
        actionPhase: 'dispatched',
        badge: `${badgePrefix} · ${subtitle}`,
      });

      const rpcTimeout =
        params.action.kind === 'wait'
          ? Math.min(MAX_WAIT_ACTION_MS, Math.max(0, params.action.ms)) + 5_000
          : params.action.kind === 'drag'
            ? Math.min(5_000, params.action.durationMs ?? 500) + 10_000
            : 15_000;

      const reqEpoch = pre.snapshot.epoch;
      const reqSeatInstanceId = pre.snapshot.seatInstanceId;
      this.recordRecentAgentAction(params.action);
      const releaseGuestOp = this.enterInFlightGuestOp();
      try {
        await this.callGuest('guest.act', { action: params.action }, rpcTimeout);
      } finally {
        releaseGuestOp();
      }

      // P0-4 / Codex Appendix B post-RPC generation & lease verification BEFORE caching, trajectory, or returning success!
      const postSnap = this.getFloorSnapshot();
      const postWorkspaceRevision = this.trajectoryStore.getWorkspaceRevision();
      const postPendingRewind = this.trajectoryStore.getPendingRewind();
      const postRecoveryRequired = this.isRecoveryRequired();
      if (
        postSnap.epoch !== reqEpoch ||
        postSnap.seatInstanceId !== reqSeatInstanceId ||
        postWorkspaceRevision !== reqWorkspaceRevision ||
        !postSnap.canAgentAct ||
        this.rewindInProgress ||
        postRecoveryRequired ||
        Boolean(postPendingRewind)
      ) {
        if (approvalTxId) {
          this.approvalManager.markDeliveryOutcome(approvalTxId, 'unknown');
        }
        this.actIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        const discardCode: VmAgentErrorCode = postRecoveryRequired
          ? 'RECOVERY_REQUIRED'
          : this.rewindInProgress ||
              postPendingRewind ||
              postWorkspaceRevision !== reqWorkspaceRevision
            ? 'REWIND_DIRECTIVE_PENDING'
            : 'DISCARDED_POST_TAKEOVER';
        const discardMessage =
          discardCode === 'RECOVERY_REQUIRED'
            ? (this.recoveryReason ?? 'Guest action completion discarded: workspace recovery required')
            : discardCode === 'REWIND_DIRECTIVE_PENDING'
              ? 'Guest action completion discarded: timeline rewind or workspace revision changed while action was in flight'
              : 'Guest action completion discarded: floor lease, epoch, or human takeover changed while action was in flight';
        this.updateLiveActionPhase(
          liveActionId,
          'interrupted',
          params.action.kind,
          subtitle,
          liveActionStartedAt,
          { cancellable: false, autoClearMs: 1_500, ...(cleanAgent ? { agent: cleanAgent } : {}) },
        );
        if (postSnap.canAgentObserve) {
          this.emitVisibleOverlay({
            ...coords,
            preview: false,
            spotlight: false,
            kind: actOverlayKind,
            actionPhase: 'interrupted',
            badge: `⚡ 已打断 · ${subtitle}`,
          });
        }
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: postSnap.seatInstanceId,
          epoch: postSnap.epoch,
          idempotencyKey: params.idempotencyKey,
          ...(guiDecision ? { decision: guiDecision } : {}),
          ...(guiRisk ? { risk: guiRisk } : {}),
          ...(approvalTxId ? { approvalTxId } : {}),
          code: discardCode,
          message: discardMessage,
          ...(postPendingRewind && postSnap.canAgentObserve
            ? { pendingRewind: postPendingRewind }
            : {}),
          snapshot: postSnap,
          pendingDelta: postSnap.canAgentObserve ? this.pendingVmDelta : null,
        };
      }

      this.recordRecentAgentAction(params.action);
      this.recordAgentActStep(params.action, probedClickMeta, cleanAgent);
      if (approvalTxId) {
        this.approvalManager.markDeliveryOutcome(approvalTxId, 'delivered');
      }
      this.updateLiveActionPhase(
        liveActionId,
        'observed',
        params.action.kind,
        subtitle,
        liveActionStartedAt,
        { cancellable: false, autoClearMs: 2_000, ...(cleanAgent ? { agent: cleanAgent } : {}) },
      );
      if (actEntryId !== null) {
        this.updateActivity(actEntryId, 'done', subtitle);
        this.emitVisibleOverlay({
          ...coords,
          preview: false,
          spotlight: false,
          pulse: false,
          doublePulse: false,
          kind: actOverlayKind,
          actionPhase: 'observed',
          badge: `${badgePrefix} · ${subtitle}`,
        });
      }
      const result: VmActResult = {
        ok: true,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: postSnap.seatInstanceId,
        epoch: postSnap.epoch,
        idempotencyKey: params.idempotencyKey,
        ...(guiDecision ? { decision: guiDecision } : {}),
        ...(guiRisk ? { risk: guiRisk } : {}),
        ...(approvalTxId ? { approvalTxId } : {}),
        snapshot: postSnap,
      };
      this.actIdem.record(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
        result,
      );
      return result;
    } catch (err) {
      if (approvalTxId) {
        this.approvalManager.markDeliveryOutcome(approvalTxId, 'unknown');
      }
      this.actIdem.abortInFlight(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
      );
      const mapped = classifyGuestRpcError(err);
      if (actEntryId !== null) {
        this.updateActivity(actEntryId, 'error', `${subtitle} 失败`);
        previewShown = false;
        this.emitVisibleOverlay({
          ...coords,
          preview: false,
          spotlight: false,
          pulse: false,
          doublePulse: false,
          kind: actOverlayKind,
          badge: `${badgePrefix} · ${subtitle} 失败`,
        });
      } else {
        clearGhostPreviewIfShown(`${badgePrefix} · ${subtitle} 失败`);
      }
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        ...(guiDecision ? { decision: guiDecision } : {}),
        ...(guiRisk ? { risk: guiRisk } : {}),
        ...(approvalTxId ? { approvalTxId } : {}),
        code: mapped.code,
        message: mapped.message,
        snapshot: snap,
      };
    } finally {
      this.setAgentActionText(null);
    }
  }

  async vmExec(
    principalId: string,
    params: VmExecParams,
    agent?: AgentSessionIdentity,
  ): Promise<VmExecResult> {
    const cleanAgent = sanitizeAgentSessionIdentity(agent);
    const badgePrefix = formatAgentBadgePrefix(cleanAgent);
    const lease = this.arbiter.checkActLease(
      VM_MACOS_SEAT_ID,
      principalId,
      params.epoch,
      params.seatInstanceId,
    );
    if (!lease.allowed || !lease.snapshot) {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot?.seatInstanceId,
        epoch: lease.snapshot?.epoch ?? params.epoch,
        idempotencyKey: params.idempotencyKey,
        code: lease.code ?? 'FLOOR_PREEMPTED',
        message: lease.message ?? 'VM write lease rejected',
        snapshot: lease.snapshot,
        pendingDelta: lease.snapshot?.canAgentObserve ? this.pendingVmDelta : null,
      };
    }

    if (this.getVmState() !== 'running') {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot.seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'VM_UNAVAILABLE',
        message: `Isolated macOS VM is not running (state=${this.getVmState()})`,
        snapshot: lease.snapshot,
      };
    }
    if (!this.guestConnected) {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot.seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'GUEST_DISCONNECTED',
        message: 'BatonPass Guest Agent is not connected on AF_VSOCK 52910',
        snapshot: lease.snapshot,
      };
    }

    if (typeof params.command !== 'string' || !params.command.trim() || params.command.length > MAX_COMMAND_CHARS) {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: lease.snapshot.seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'INVALID_TARGET',
        message: `command must be a non-empty string (<= ${MAX_COMMAND_CHARS} chars)`,
        snapshot: lease.snapshot,
      };
    }

    const timeoutMs =
      typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
        ? Math.max(MIN_EXEC_TIMEOUT_MS, Math.min(MAX_EXEC_TIMEOUT_MS, Math.round(params.timeoutMs)))
        : DEFAULT_EXEC_TIMEOUT_MS;

    // P0-2/P0-3 Persistent recovery lock hard gate BEFORE reserveInFlight / HOLD / AF_VSOCK
    if (this.isRecoveryRequired()) {
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'RECOVERY_REQUIRED',
        message:
          this.recoveryReason ??
          'Workspace restore requires human recovery acknowledgment before Agent writes can resume',
        snapshot: snap,
        pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
      };
    }

    // Wave 4 Synchronized Memory Rewind hard gate BEFORE reserveInFlight / HOLD / AF_VSOCK (#271/#280)
    if (this.rewindInProgress) {
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'REWIND_DIRECTIVE_PENDING',
        message: 'Timeline rewind is currently in progress; wait until rewind completes and acknowledge pendingRewind.rewindId',
        pendingRewind: this.trajectoryStore.getPendingRewind(),
        snapshot: snap,
        pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
      };
    }
    if (params.workspaceRevision !== undefined) {
      const currentRev = this.trajectoryStore.getWorkspaceRevision();
      if (
        typeof params.workspaceRevision !== 'number' ||
        !Number.isFinite(params.workspaceRevision) ||
        Math.floor(params.workspaceRevision) !== currentRev
      ) {
        const snap = this.getFloorSnapshot();
        const pending = this.trajectoryStore.getPendingRewind();
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: snap.seatInstanceId,
          epoch: snap.epoch,
          idempotencyKey: params.idempotencyKey,
          code: pending ? 'REWIND_DIRECTIVE_PENDING' : 'FLOOR_PREEMPTED',
          message: `Stale workspaceRevision (${String(params.workspaceRevision)} !== current ${currentRev}); re-observe workspace before executing commands`,
          ...(pending ? { pendingRewind: pending } : {}),
          snapshot: snap,
          pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
    }
    if (typeof params.ackRewindId === 'string' && params.ackRewindId.trim().length > 0) {
      this.ackRewindById(params.ackRewindId);
    }
    const initialExecRewind = this.trajectoryStore.getPendingRewind();
    if (initialExecRewind) {
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'REWIND_DIRECTIVE_PENDING',
        message: initialExecRewind.instruction
          ? `Timeline rewound to "${initialExecRewind.targetLabel}": ${initialExecRewind.instruction} (acknowledge via ackRewindId="${initialExecRewind.rewindId}")`
          : `Timeline rewound to "${initialExecRewind.targetLabel}" (acknowledge via ackRewindId="${initialExecRewind.rewindId}")`,
        pendingRewind: initialExecRewind,
        snapshot: snap,
        pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
      };
    }

    const seatInstanceId = lease.snapshot.seatInstanceId;
    const idem = this.execIdem.reserveInFlight(
      principalId,
      VM_MACOS_SEAT_ID,
      seatInstanceId,
      params.idempotencyKey,
      {
        tool: 'vm.exec',
        command: params.command,
        cwd: params.cwd ?? null,
        timeoutMs,
      },
    );
    if (idem.kind === 'replay') {
      return idem.result;
    }
    if (idem.kind === 'conflict' || idem.kind === 'in_flight') {
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'IDEMPOTENCY_CONFLICT',
        message: idem.message,
        snapshot: lease.snapshot,
      };
    }

    const payloadHash = idem.payloadHash;
    const risk = this.assessCommandRisk(params.command, params.cwd);
    const safeCmdPreview = sanitizeOverlayText(params.command, 56);

    // 0. Wave 3 Permeable File Membrane Co-Edit Collision Lock BEFORE HOLD/AF_VSOCK (#237)
    const initialCoEdit = detectCoEditCommandConflict(
      params.command,
      params.cwd,
      this.getLiveCoEditLocks(),
    );
    if (initialCoEdit.conflict) {
      this.execIdem.abortInFlight(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
      );
      const lockedBase = sanitizeOverlayText(path.posix.basename(initialCoEdit.lock.relativePath), 40);
      this.pushActivity('error', `✏️ 协编避让: ${lockedBase}`);
      this.emitVisibleOverlay({
        kind: 'hold',
        badge: `✏️ 协编避让 · ${lockedBase} 正由人类编辑`,
      });
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        code: 'COEDIT_CONFLICT',
        message: initialCoEdit.reason,
        coEditLock: initialCoEdit.lock,
        snapshot: snap,
        pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
      };
    }

    // 1. DENY -> immediately block without touching guest
    if (risk.decision === 'DENY') {
      this.execIdem.abortInFlight(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
      );
      this.pushActivity('error', `已拦截高危命令: ${safeCmdPreview}`);
      this.emitVisibleOverlay({
        kind: 'exec',
        badge: `⛔ 已拦截 · ${safeCmdPreview}`,
      });
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId,
        epoch: lease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        decision: 'DENY',
        risk,
        code: 'COMMAND_DENIED',
        message: `Command denied by policy (${risk.ruleId}): ${risk.reason}`,
        snapshot: this.getFloorSnapshot(),
      };
    }

    // 2. HOLD -> pop up trusted host Commit Card and await human decision
    let approvalTxId: string | undefined;
    let execEntryId: number | null = null;
    const execLiveActionId = `exec_${crypto.randomUUID().slice(0, 8)}`;
    const execLiveStartedAt = Date.now();
    if (risk.decision === 'HOLD') {
      if (this.hoverBrakeActive) {
        this.hoverBrakeActive = false;
        this.wakeHoverBrakeWaiters('cleared');
      }
      execEntryId = this.pushActivity('hold', `待审批: ${safeCmdPreview}`);
      this.updateLiveActionPhase(
        execLiveActionId,
        'preview',
        'exec',
        `待审批: ${safeCmdPreview}`,
        execLiveStartedAt,
        { cancellable: true },
      );
      this.emitVisibleOverlay({
        hoverBrake: false,
        kind: 'hold',
        actionPhase: 'preview',
        badge: `⛨ 待审批 · ${safeCmdPreview}`,
      });

      let resolveOutcome!: (outcome: HoldReleaseOutcome) => void;
      const outcomePromise = new Promise<HoldReleaseOutcome>((resolve) => {
        resolveOutcome = resolve;
      });

      const created = this.approvalManager.hold(
        {
          principalId,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId,
          epoch: lease.snapshot.epoch,
          docGen: lease.snapshot.docGen,
          policyVersion: VM_EXEC_POLICY_VERSION,
          target: {
            url: 'vm://macos/zsh',
            origin: 'vm://macos',
            pathname: '/zsh',
            method: 'EXEC',
            operationId: 'vm.exec',
          },
          businessFields: {
            command: params.command,
            cwd: params.cwd ?? '(guest default)',
            riskLevel: risk.riskLevel,
            ruleId: risk.ruleId,
            reason: risk.reason,
          },
          summaryText: `vm.exec: ${params.command.replace(/\s+/g, ' ').slice(0, 120)}`,
          idempotencyKey: params.idempotencyKey,
          timeoutMs: this.holdTimeoutMs,
        },
        (outcome) => resolveOutcome(outcome),
      );
      approvalTxId = created.transaction.txId;

      const outcome = await outcomePromise;
      if (!outcome.allow) {
        this.execIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        const code: VmAgentErrorCode =
          outcome.status === 'rejected'
            ? 'APPROVAL_REJECTED'
            : outcome.status === 'timeout'
              ? 'APPROVAL_TIMEOUT'
              : outcome.reason === 'human_takeover'
                ? 'APPROVAL_CANCELLED_TAKEOVER'
                : 'APPROVAL_CANCELLED';
        const snap = this.getFloorSnapshot();
        this.updateLiveActionPhase(
          execLiveActionId,
          'interrupted',
          'exec',
          `审批未通过: ${safeCmdPreview}`,
          execLiveStartedAt,
          { cancellable: false, autoClearMs: 1_500 },
        );
        if (execEntryId !== null && snap.canAgentObserve) {
          this.updateActivity(execEntryId, 'error', `审批未通过: ${safeCmdPreview}`);
          this.emitVisibleOverlay({
            kind: 'hold',
            actionPhase: 'interrupted',
            badge: `✕ 审批未通过 · ${safeCmdPreview}`,
          });
        }
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: snap.seatInstanceId,
          epoch: snap.epoch,
          idempotencyKey: params.idempotencyKey,
          decision: 'HOLD',
          risk,
          approvalTxId,
          code,
          message: `Command approval ${outcome.status} (${outcome.reason})`,
          snapshot: snap,
          pendingDelta: snap.canAgentObserve ? this.pendingVmDelta : null,
        };
      }

      // Post-approval lease & connection re-check before dispatching to guest!
      const postApprovalLease = this.arbiter.checkActLease(
        VM_MACOS_SEAT_ID,
        principalId,
        params.epoch,
        params.seatInstanceId,
      );
      if (!postApprovalLease.allowed || !postApprovalLease.snapshot) {
        this.execIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: postApprovalLease.snapshot?.seatInstanceId,
          epoch: postApprovalLease.snapshot?.epoch ?? params.epoch,
          idempotencyKey: params.idempotencyKey,
          decision: 'HOLD',
          risk,
          approvalTxId,
          code: postApprovalLease.code ?? 'FLOOR_PREEMPTED',
          message: postApprovalLease.message ?? 'Floor lease changed after approval',
          snapshot: postApprovalLease.snapshot,
          pendingDelta: postApprovalLease.snapshot?.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
      if (this.getVmState() !== 'running' || !this.guestConnected) {
        this.execIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: postApprovalLease.snapshot.seatInstanceId,
          epoch: postApprovalLease.snapshot.epoch,
          idempotencyKey: params.idempotencyKey,
          decision: 'HOLD',
          risk,
          approvalTxId,
          code: this.getVmState() !== 'running' ? 'VM_UNAVAILABLE' : 'GUEST_DISCONNECTED',
          message: 'VM or Guest Agent disconnected before approved command could execute',
          snapshot: postApprovalLease.snapshot,
        };
      }

      // Anti-TOCTOU post-HOLD co-edit lock re-check (#237)
      const postHoldCoEdit = detectCoEditCommandConflict(
        params.command,
        params.cwd,
        this.getLiveCoEditLocks(),
      );
      if (postHoldCoEdit.conflict) {
        if (approvalTxId) {
          this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
        }
        this.execIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        const lockedBase = sanitizeOverlayText(path.posix.basename(postHoldCoEdit.lock.relativePath), 40);
        this.pushActivity('error', `✏️ 协编避让: ${lockedBase}`);
        this.emitVisibleOverlay({
          kind: 'hold',
          badge: `✏️ 协编避让 · ${lockedBase} 正由人类编辑`,
        });
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: postApprovalLease.snapshot.seatInstanceId,
          epoch: postApprovalLease.snapshot.epoch,
          idempotencyKey: params.idempotencyKey,
          decision: 'HOLD',
          risk,
          approvalTxId,
          code: 'COEDIT_CONFLICT',
          message: postHoldCoEdit.reason,
          coEditLock: postHoldCoEdit.lock,
          snapshot: postApprovalLease.snapshot,
          pendingDelta: postApprovalLease.snapshot.canAgentObserve ? this.pendingVmDelta : null,
        };
      }
    }

    // 2c. Anti-TOCTOU pre-VSOCK Lease / Recovery / Rewind / workspaceRevision check (#271/#280/P0-4)
    const preExecLease = this.arbiter.checkActLease(
      VM_MACOS_SEAT_ID,
      principalId,
      params.epoch,
      params.seatInstanceId,
    );
    if (!preExecLease.allowed || !preExecLease.snapshot) {
      if (approvalTxId) {
        this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
      }
      this.execIdem.abortInFlight(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
      );
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: preExecLease.snapshot?.seatInstanceId,
        epoch: preExecLease.snapshot?.epoch ?? params.epoch,
        idempotencyKey: params.idempotencyKey,
        decision: risk.decision,
        risk,
        ...(approvalTxId ? { approvalTxId } : {}),
        code: preExecLease.code ?? 'FLOOR_PREEMPTED',
        message: preExecLease.message ?? 'Floor lease changed before command dispatch',
        snapshot: preExecLease.snapshot,
        pendingDelta: preExecLease.snapshot?.canAgentObserve ? this.pendingVmDelta : null,
      };
    }
    if (this.isRecoveryRequired()) {
      if (approvalTxId) {
        this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
      }
      this.execIdem.abortInFlight(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
      );
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: preExecLease.snapshot.seatInstanceId,
        epoch: preExecLease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        decision: risk.decision,
        risk,
        ...(approvalTxId ? { approvalTxId } : {}),
        code: 'RECOVERY_REQUIRED',
        message:
          this.recoveryReason ??
          'Workspace restore requires human recovery acknowledgment before Agent writes can resume',
        snapshot: preExecLease.snapshot,
        pendingDelta: preExecLease.snapshot.canAgentObserve ? this.pendingVmDelta : null,
      };
    }
    const preExecRewind = this.trajectoryStore.getPendingRewind();
    if (this.rewindInProgress || preExecRewind) {
      if (approvalTxId) {
        this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
      }
      this.execIdem.abortInFlight(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
      );
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: preExecLease.snapshot.seatInstanceId,
        epoch: preExecLease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        decision: risk.decision,
        risk,
        ...(approvalTxId ? { approvalTxId } : {}),
        code: 'REWIND_DIRECTIVE_PENDING',
        message: preExecRewind
          ? preExecRewind.instruction
            ? `Timeline rewound to "${preExecRewind.targetLabel}": ${preExecRewind.instruction} (acknowledge via ackRewindId="${preExecRewind.rewindId}")`
            : `Timeline rewound to "${preExecRewind.targetLabel}" (acknowledge via ackRewindId="${preExecRewind.rewindId}")`
          : 'Timeline rewind is currently in progress; wait until rewind completes and acknowledge pendingRewind.rewindId',
        pendingRewind: preExecRewind,
        snapshot: preExecLease.snapshot,
        pendingDelta: preExecLease.snapshot.canAgentObserve ? this.pendingVmDelta : null,
      };
    }
    const reqEpoch = preExecLease.snapshot.epoch;
    const reqSeatInstanceId = preExecLease.snapshot.seatInstanceId;
    const reqWorkspaceRevision = this.trajectoryStore.getWorkspaceRevision();
    if (
      params.workspaceRevision !== undefined &&
      Math.floor(params.workspaceRevision) !== reqWorkspaceRevision
    ) {
      if (approvalTxId) {
        this.approvalManager.markDeliveryOutcome(approvalTxId, 'failed');
      }
      this.execIdem.abortInFlight(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
      );
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: preExecLease.snapshot.seatInstanceId,
        epoch: preExecLease.snapshot.epoch,
        idempotencyKey: params.idempotencyKey,
        decision: risk.decision,
        risk,
        ...(approvalTxId ? { approvalTxId } : {}),
        code: 'FLOOR_PREEMPTED',
        message: `Stale workspaceRevision (${String(params.workspaceRevision)} !== current ${reqWorkspaceRevision}) before dispatch`,
        snapshot: preExecLease.snapshot,
        pendingDelta: preExecLease.snapshot.canAgentObserve ? this.pendingVmDelta : null,
      };
    }

    // 3. Execute via VSOCK guest.exec
    this.setAgentActionText(`执行命令: ${safeCmdPreview}`);
    if (execEntryId !== null) {
      this.updateActivity(execEntryId, 'active', `执行命令: ${safeCmdPreview}`);
    } else {
      execEntryId = this.pushActivity('active', `执行命令: ${safeCmdPreview}`);
    }
    this.updateLiveActionPhase(
      execLiveActionId,
      'dispatched',
      'exec',
      `执行命令: ${safeCmdPreview}`,
      execLiveStartedAt,
      { cancellable: false, ...(cleanAgent ? { agent: cleanAgent } : {}) },
    );
    this.emitVisibleOverlay({
      kind: 'exec',
      actionPhase: 'dispatched',
      badge: `${badgePrefix} · 执行命令: ${safeCmdPreview}`,
    });
    const t0 = Date.now();
    this.onAgentExecStateChange?.(true);
    try {
      const releaseGuestOp = this.enterInFlightGuestOp();
      let raw: Record<string, unknown>;
      try {
        raw = await this.callGuest(
          'guest.exec',
          {
            command: params.command,
            ...(params.cwd ? { cwd: params.cwd } : {}),
            timeoutMs,
          },
          timeoutMs + 5_000,
        );
      } finally {
        releaseGuestOp();
      }

      // P0-4 / Codex Appendix B post-RPC generation & lease verification BEFORE reading stdout/stderr, recording trajectory, or caching idempotency!
      const postSnap = this.getFloorSnapshot();
      const postWorkspaceRevision = this.trajectoryStore.getWorkspaceRevision();
      const postPendingRewind = this.trajectoryStore.getPendingRewind();
      const postRecoveryRequired = this.isRecoveryRequired();
      if (
        postSnap.epoch !== reqEpoch ||
        postSnap.seatInstanceId !== reqSeatInstanceId ||
        postWorkspaceRevision !== reqWorkspaceRevision ||
        !postSnap.canAgentAct ||
        this.rewindInProgress ||
        postRecoveryRequired ||
        Boolean(postPendingRewind)
      ) {
        if (approvalTxId) {
          this.approvalManager.markDeliveryOutcome(approvalTxId, 'unknown');
        }
        this.execIdem.abortInFlight(
          principalId,
          VM_MACOS_SEAT_ID,
          seatInstanceId,
          params.idempotencyKey,
          payloadHash,
        );
        const discardCode: VmAgentErrorCode = postRecoveryRequired
          ? 'RECOVERY_REQUIRED'
          : this.rewindInProgress ||
              postPendingRewind ||
              postWorkspaceRevision !== reqWorkspaceRevision
            ? 'REWIND_DIRECTIVE_PENDING'
            : 'DISCARDED_POST_TAKEOVER';
        const discardMessage =
          discardCode === 'RECOVERY_REQUIRED'
            ? (this.recoveryReason ?? 'Guest command output discarded: workspace recovery required')
            : discardCode === 'REWIND_DIRECTIVE_PENDING'
              ? 'Guest command output discarded: timeline rewind or workspace revision changed while command was in flight'
              : 'Guest command output discarded: floor lease, epoch, or human takeover changed while command was in flight';
        this.updateLiveActionPhase(
          execLiveActionId,
          'interrupted',
          'exec',
          `执行命令: ${safeCmdPreview}`,
          execLiveStartedAt,
          { cancellable: false, autoClearMs: 1_500, ...(cleanAgent ? { agent: cleanAgent } : {}) },
        );
        if (postSnap.canAgentObserve) {
          this.emitVisibleOverlay({
            kind: 'exec',
            actionPhase: 'interrupted',
            badge: `⚡ 已打断 · ${safeCmdPreview}`,
          });
        }
        return {
          ok: false,
          seatId: VM_MACOS_SEAT_ID,
          seatInstanceId: postSnap.seatInstanceId,
          epoch: postSnap.epoch,
          idempotencyKey: params.idempotencyKey,
          decision: risk.decision,
          risk,
          ...(approvalTxId ? { approvalTxId } : {}),
          code: discardCode,
          message: discardMessage,
          ...(postPendingRewind && postSnap.canAgentObserve
            ? { pendingRewind: postPendingRewind }
            : {}),
          snapshot: postSnap,
          pendingDelta: postSnap.canAgentObserve ? this.pendingVmDelta : null,
        };
      }

      if (approvalTxId) {
        this.approvalManager.markDeliveryOutcome(approvalTxId, 'delivered');
      }

      const rawStdout = typeof raw.stdout === 'string' ? raw.stdout : '';
      const rawStderr = typeof raw.stderr === 'string' ? raw.stderr : '';
      const outTrunc = truncateUtf8(rawStdout, MAX_STDIO_BYTES);
      const errTrunc = truncateUtf8(rawStderr, MAX_STDIO_BYTES);
      const exitCode =
        typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode)
          ? raw.exitCode
          : raw.exitCode === null
            ? null
            : 0;
      const timedOut = Boolean(raw.timedOut);
      const durationMs =
        typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
          ? Math.max(0, Math.round(raw.durationMs))
          : Date.now() - t0;

      this.updateLiveActionPhase(
        execLiveActionId,
        'observed',
        'exec',
        `完成命令: ${safeCmdPreview}`,
        execLiveStartedAt,
        { cancellable: false, autoClearMs: 2_000, ...(cleanAgent ? { agent: cleanAgent } : {}) },
      );
      if (execEntryId !== null) {
        const failed = timedOut || (exitCode !== null && exitCode !== 0);
        this.updateActivity(
          execEntryId,
          failed ? 'error' : 'done',
          failed ? `命令退出(${exitCode ?? 'timeout'}): ${safeCmdPreview}` : `执行命令: ${safeCmdPreview}`,
        );
        this.emitVisibleOverlay({
          kind: 'exec',
          actionPhase: 'observed',
          badge: failed
            ? `${badgePrefix} · 命令退出(${exitCode ?? 'timeout'}): ${safeCmdPreview}`
            : `${badgePrefix} · 完成命令: ${safeCmdPreview}`,
        });
      }

      if (this.trajectoryStore.isRecordingEnabled()) {
        this.trajectoryStore.recordStep({
          source: 'agent',
          kind: 'exec',
          appName: this.activeApp,
          commandPreview: params.command,
          summary: `执行命令：${safeCmdPreview}`,
          ...(cleanAgent ? { agent: cleanAgent } : {}),
        });
        this.notifyStateChange();
      }
      if (!timedOut && isMutatingVmCommand(params.command, risk)) {
        try {
          this.onAgentMilestone?.(safeCmdPreview);
        } catch {}
      }
      const result: VmExecResult = {
        ok: true,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: postSnap.seatInstanceId,
        epoch: postSnap.epoch,
        idempotencyKey: params.idempotencyKey,
        decision: risk.decision,
        risk,
        ...(approvalTxId ? { approvalTxId } : {}),
        exitCode,
        stdout: outTrunc.text,
        stderr: errTrunc.text,
        stdoutTruncated: Boolean(raw.stdoutTruncated) || outTrunc.truncated,
        stderrTruncated: Boolean(raw.stderrTruncated) || errTrunc.truncated,
        timedOut,
        durationMs,
        snapshot: postSnap,
      };
      this.execIdem.record(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
        result,
      );
      return result;
    } catch (err) {
      if (approvalTxId) {
        this.approvalManager.markDeliveryOutcome(approvalTxId, 'unknown');
      }
      this.execIdem.abortInFlight(
        principalId,
        VM_MACOS_SEAT_ID,
        seatInstanceId,
        params.idempotencyKey,
        payloadHash,
      );
      const mapped = classifyGuestRpcError(err);
      if (execEntryId !== null) {
        this.updateActivity(execEntryId, 'error', `命令失败: ${safeCmdPreview}`);
        this.emitVisibleOverlay({
          kind: 'exec',
          badge: `${badgePrefix} · 命令失败: ${safeCmdPreview}`,
        });
      }
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        decision: risk.decision,
        risk,
        ...(approvalTxId ? { approvalTxId } : {}),
        code: mapped.code,
        message: mapped.message,
        snapshot: snap,
      };
    } finally {
      this.onAgentExecStateChange?.(false);
      this.setAgentActionText(null);
    }
  }

  async vmFloorAckDelta(
    principalId: string,
    params: VmFloorAckDeltaParams,
  ): Promise<VmFloorAckDeltaResult> {
    const res = this.arbiter.ackDelta(
      VM_MACOS_SEAT_ID,
      principalId,
      params.deltaVersion,
      params.seatInstanceId,
    );
    if (res.ok) {
      this.pendingVmDelta = null;
      this.notifyStateChange();
    }
    return res;
  }

  // ---- Stage 6A: Guest-Inside Agent Enablement (`bp` CLI / `bp mcp`) Controlled Host Methods ----

  async handleGuestStatus(_agent?: AgentSessionIdentity): Promise<VmAgentStatusResult> {
    return this.vmStatus(this.principalId);
  }

  handleGuestContext(extras: {
    processTree?: BpContextPayload['processTree'];
    exploration?: BpContextExplorationSummary;
    activeMergeSlot?: BpContextActiveMergeSlot | null;
    activeAsk?: BpContextPayload['activeAsk'];
    relays: BatonRelaySummary;
    verifiedDecisions?: HumanDecisionRecord[];
    observedDecisions?: HumanDecisionRecord[];
    attentionDecisions?: HumanDecisionRecord[];
  }): BpContextPayload {
    const generatedAt = Date.now();
    const floor = this.getFloorSnapshot();
    const sharedFolders = toSanitizedSharedFolderViews(this.getEnabledFolders());
    const vmState = this.getVmState();
    const canObserve = floor.canAgentObserve && vmState !== 'paused';

    if (!canObserve) {
      const emptyRelays: BatonRelaySummary = {
        total: 0,
        openCount: 0,
        claimedCount: 0,
        completedCount: 0,
        cancelledCount: 0,
        expiredCount: 0,
        openBatons: [],
        claimedBatons: [],
      };
      return {
        generatedAt,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: floor.seatInstanceId,
        vmState,
        guestConnected: this.guestConnected,
        guestPermissions: { ...this.guestPermissions },
        activeApp: null,
        floor,
        sharedFolders,
        pendingDelta: null,
        pendingRewind: null,
        spatialFences: [],
        activeDirectives: [],
        recentSteps: [],
        activeAsk: null,
        relays: emptyRelays,
        verifiedDecisions: [],
        observedDecisions: [],
        attentionDecisions: [],
        markdown: [
          '# BatonPass Context (Privacy Blinded)',
          `- Floor: **${floor.state}** (epoch=${floor.epoch}) — Human control or VM pause is active.`,
          '- Wait until the human hands back control before observing or acting.',
        ].join('\n'),
      };
    }

    const timeline = this.trajectoryStore.getPublicSummary();
    const pendingRewind = this.trajectoryStore.getPendingRewind();
    const spatialFences = this.getSpatialFences();
    const activeDirectives = this.getSpatialDirectives();
    const membrane = this.getMembraneState(true);
    const recentSteps = timeline.recentSteps.slice(-12);

    // Defensively strip any thumbnailBase64 or unexpected host paths from processTree nodes
    let safeTree: BpContextPayload['processTree'] | undefined;
    if (extras.processTree) {
      safeTree = {
        liveBranchId: extras.processTree.liveBranchId,
        ...(extras.processTree.liveBranchLabel
          ? { liveBranchLabel: extras.processTree.liveBranchLabel }
          : {}),
        liveHeadNodeId: extras.processTree.liveHeadNodeId,
        recentNodes: extras.processTree.recentNodes.slice(-20).map((n): ProcessTreeNode => ({
          nodeId: n.nodeId,
          branchId: n.branchId,
          parentNodeId: n.parentNodeId,
          fileBaseNodeId: n.fileBaseNodeId,
          kind: n.kind,
          seq: n.seq,
          timestamp: n.timestamp,
          label: n.label,
          ...(n.note ? { note: n.note } : {}),
          trigger: n.trigger,
          ...(n.checkpointId ? { checkpointId: n.checkpointId } : {}),
          sharedFolderSnapshots: [],
          changedFileCount: n.changedFileCount,
          ...(n.starred ? { starred: true } : {}),
          ...(n.rejected ? { rejected: true } : {}),
          ...(n.coreEventSummary ? { coreEventSummary: n.coreEventSummary } : {}),
          ...(n.coreEvents ? { coreEvents: [...n.coreEvents] } : {}),
          ...(n.keyFiles ? { keyFiles: [...n.keyFiles] } : {}),
          ...(n.agent ? { agent: { ...n.agent } } : {}),
        })),
      };
    }

    const mdLines: string[] = [
      '# BatonPass Isolated macOS Context',
      `- **Floor**: \`${floor.state}\` (epoch=\`${floor.epoch}\`, canObserve=${floor.canAgentObserve}, canAct=${floor.canAgentAct})`,
      `- **VM**: \`${vmState}\` | Guest Agent: ${this.guestConnected ? 'connected' : 'disconnected'} | Active App: ${this.activeApp ?? '(none)'}`,
    ];
    if (sharedFolders.length > 0) {
      mdLines.push(
        `- **Shared Folders**: ${sharedFolders.map((f) => `\`${f.guestPath}\` (${f.mode})`).join(', ')}`,
      );
    }
    if (this.pendingVmDelta) {
      mdLines.push(
        `- **⚠️ Pending Human Delta (v${this.pendingVmDelta.deltaVersion})**: ${this.pendingVmDelta.summary} — run \`bp ack --delta ${this.pendingVmDelta.deltaVersion}\` before writing.`,
      );
      if (this.pendingVmDelta.pinnedHumanEdits && this.pendingVmDelta.pinnedHumanEdits.length > 0) {
        mdLines.push(
          `  - Pinned human edits: ${this.pendingVmDelta.pinnedHumanEdits.slice(0, 6).join(' | ')}`,
        );
      }
    }
    if (pendingRewind) {
      mdLines.push(
        `- **↺ Pending Rewind (\`${pendingRewind.rewindId}\`)**: rewound to "${pendingRewind.targetLabel}"${pendingRewind.instruction ? ` — instruction: ${pendingRewind.instruction}` : ''}`,
      );
    }
    const pendingDirectives = activeDirectives.filter((d) => d.status === 'pending');
    if (pendingDirectives.length > 0) {
      mdLines.push(
        `- **🎯 Pending Spatial Directives (${pendingDirectives.length})**: ${pendingDirectives.map((d) => `[${d.id}] ${d.instruction}`).join(' ; ')}`,
      );
    }
    if (spatialFences.length > 0) {
      mdLines.push(
        `- **🚧 Active Geofences (${spatialFences.length})**: ${spatialFences.map((f) => `${f.kind}${f.label ? `(${f.label})` : ''}`).join(', ')}`,
      );
    }
    const pendingDropCount = membrane.drops.filter((d) => d.status === 'pending').length;
    if (pendingDropCount > 0 || membrane.activeLocks.length > 0) {
      mdLines.push(
        `- **📥 Membrane**: ${pendingDropCount} pending drop(s), ${membrane.activeLocks.length} active host co-edit lock(s)`,
      );
    }
    let safeExploration: BpContextExplorationSummary | undefined;
    if (extras.exploration) {
      const rawSlots = Array.isArray(extras.exploration.activeSlots)
        ? extras.exploration.activeSlots
        : [];
      const activeSlots: BpContextExplorationSlotItem[] = rawSlots.slice(0, 16).map((s) => ({
        slotId: sanitizeOverlayText(s.slotId, 80),
        branchId: sanitizeOverlayText(s.branchId, 80),
        branchLabel: sanitizeOverlayText(s.branchLabel, 80),
        guestPath: sanitizeOverlayText(s.guestPath, 200),
        premise: sanitizeOverlayText(s.premise, 240),
        ...(s.harness ? { harness: sanitizeOverlayText(s.harness, 48) } : {}),
      }));
      safeExploration = {
        enabled: Boolean(extras.exploration.enabled),
        activeSlotCount: Math.max(0, Math.floor(Number(extras.exploration.activeSlotCount) || 0)),
        maxConcurrentSlots: Math.max(
          1,
          Math.floor(Number(extras.exploration.maxConcurrentSlots) || 1),
        ),
        maxBranchesPerTask: Math.max(
          1,
          Math.floor(Number(extras.exploration.maxBranchesPerTask) || 1),
        ),
        allowMultiHarnessParallel: Boolean(extras.exploration.allowMultiHarnessParallel),
        activeSlots,
      };
    }

    if (safeTree) {
      mdLines.push(
        `- **🌳 Process Tree**: branch \`${safeTree.liveBranchLabel ?? safeTree.liveBranchId}\` (${safeTree.recentNodes.length} recent nodes)`,
      );
    }
    if (safeExploration) {
      if (safeExploration.enabled) {
        mdLines.push(
          `- **🌿 Parallel Exploration (ENABLED)**: ${safeExploration.activeSlotCount}/${safeExploration.maxConcurrentSlots} active slot(s) (budget: ${safeExploration.maxBranchesPerTask} branches/task) — call \`bp_tree_fork_explore\` / \`bp explore\` to branch in isolated CoW slots, \`bp_tree_compare\` to compare, \`bp_tree_propose_merge\` to propose merge.`,
        );
      } else {
        mdLines.push(
          `- **🌿 Parallel Exploration (OFF)**: Host toggle is off (${safeExploration.activeSlotCount}/${safeExploration.maxConcurrentSlots} active). Ask the human to enable「🤖 自主探索」in Process Tree before calling \`bp_tree_fork_explore\`.`,
        );
      }
      for (const slot of safeExploration.activeSlots.slice(0, 8)) {
        const harnessPart = slot.harness ? ` [${slot.harness}]` : '';
        const premisePart = slot.premise ? ` — ${slot.premise}` : '';
        mdLines.push(
          `  - \`${slot.branchLabel}\`${harnessPart}: \`${slot.guestPath}\`${premisePart}`,
        );
      }
    }
    let safeActiveMergeSlot: BpContextActiveMergeSlot | undefined;
    if (extras.activeMergeSlot && canObserve) {
      const ms = extras.activeMergeSlot;
      const safeInputs: Record<string, string> = {};
      for (const [k, v] of Object.entries(ms.readOnlyInputPaths ?? {})) {
        if (typeof v === 'string' && v.trim()) {
          safeInputs[sanitizeOverlayText(k, 24)] = sanitizeOverlayText(v, 220);
        }
      }
      safeActiveMergeSlot = {
        mergeId: sanitizeOverlayText(ms.mergeId, 80),
        status: ms.status,
        instruction: sanitizeOverlayText(ms.instruction, 400),
        mountName: sanitizeOverlayText(ms.mountName, 80),
        guestRootPath: sanitizeOverlayText(ms.guestRootPath, 220),
        mergeBriefGuestPath: sanitizeOverlayText(ms.mergeBriefGuestPath, 240),
        writableOutputGuestPath: sanitizeOverlayText(ms.writableOutputGuestPath, 220),
        readOnlyInputPaths: safeInputs,
        expectedRelativeFiles: (Array.isArray(ms.expectedRelativeFiles) ? ms.expectedRelativeFiles : [])
          .slice(0, 32)
          .map((f) => sanitizeOverlayText(f, 160)),
        submitHint: sanitizeOverlayText(ms.submitHint, 260),
      };
      mdLines.push(
        `- **🔀 Active Layer-3 Semantic Merge Slot (\`${safeActiveMergeSlot.mergeId}\`, status=\`${safeActiveMergeSlot.status}\`)**:`,
      );
      mdLines.push(`  - **Human Fusion Goal**: ${safeActiveMergeSlot.instruction}`);
      mdLines.push(`  - **Read-Only Brief**: \`${safeActiveMergeSlot.mergeBriefGuestPath}\``);
      mdLines.push(`  - **Writable Output**: \`${safeActiveMergeSlot.writableOutputGuestPath}\``);
      mdLines.push(`  - **Submit When Ready**: \`${safeActiveMergeSlot.submitHint}\``);
    }
    if (extras.activeAsk) {
      mdLines.push(`- **💬 Active Ask (\`${extras.activeAsk.askId}\`)**: ${extras.activeAsk.question}`);
    }
    // M0-2: Strictly separate Verified Human Decisions, System-Observed Edits, and Attention Required (conflict/expired/superseded).
    // Defense-in-depth: never allow system_observed, conflict, expired, or superseded records under Verified Human Decisions!
    const ACTIVE_CONFIRMED_STATUSES = new Set(['confirmed', 'received', 'applied', 'verified']);
    const rawVerified = Array.isArray(extras.verifiedDecisions) ? extras.verifiedDecisions : [];
    const rawObserved = Array.isArray(extras.observedDecisions) ? extras.observedDecisions : [];
    const rawAttention = Array.isArray(extras.attentionDecisions) ? extras.attentionDecisions : [];

    const verifiedDecisions: HumanDecisionRecord[] = [];
    const observedDecisions: HumanDecisionRecord[] = [];
    const attentionDecisions: HumanDecisionRecord[] = [];
    const seenIds = new Set<string>();

    const isExpired = (d: HumanDecisionRecord) =>
      typeof d.expiresAt === 'number' && Number.isFinite(d.expiresAt) && d.expiresAt <= generatedAt;
    const isSuperseded = (d: HumanDecisionRecord) =>
      typeof d.supersededBy === 'string' && d.supersededBy.trim().length > 0;

    for (const d of rawAttention) {
      if (!d || seenIds.has(d.decisionId)) continue;
      seenIds.add(d.decisionId);
      attentionDecisions.push({ ...d });
    }
    for (const d of rawVerified) {
      if (!d || seenIds.has(d.decisionId)) continue;
      seenIds.add(d.decisionId);
      if (d.status === 'conflict' || isExpired(d) || isSuperseded(d)) {
        attentionDecisions.push({ ...d });
      } else if (d.provenance === 'human_verified' && ACTIVE_CONFIRMED_STATUSES.has(d.status)) {
        verifiedDecisions.push({ ...d });
      } else if (d.provenance === 'system_observed' || d.status === 'observed') {
        observedDecisions.push({ ...d });
      } else if (d.status !== 'retracted') {
        attentionDecisions.push({ ...d });
      }
    }
    for (const d of rawObserved) {
      if (!d || seenIds.has(d.decisionId)) continue;
      seenIds.add(d.decisionId);
      if (d.status === 'conflict' || isExpired(d) || isSuperseded(d)) {
        attentionDecisions.push({ ...d });
      } else if (d.status !== 'retracted') {
        observedDecisions.push({ ...d });
      }
    }

    if (verifiedDecisions.length > 0) {
      mdLines.push(
        `- **✅ 人明确确认且适用于此处 / Verified Human Decisions (${verifiedDecisions.length})**:`,
      );
      for (const dec of verifiedDecisions.slice(0, 6)) {
        const reasonPart = dec.reason ? ` — ${dec.reason}` : '';
        mdLines.push(`  - [${dec.status}/${dec.source}/${dec.scope}] ${dec.summary}${reasonPart}`);
      }
    }
    if (observedDecisions.length > 0) {
      mdLines.push(
        `- **👀 仅观察到的改动 / System-Observed Edits (${observedDecisions.length})**:`,
      );
      for (const dec of observedDecisions.slice(0, 6)) {
        mdLines.push(`  - [${dec.provenance}/${dec.status}/${dec.source}] ${dec.summary}`);
      }
    }
    if (attentionDecisions.length > 0) {
      mdLines.push(
        `- **⚠️ 冲突 / 过期 / 被替代 / Attention Required (${attentionDecisions.length})**:`,
      );
      for (const dec of attentionDecisions.slice(0, 6)) {
        const flags: string[] = [dec.status];
        if (isSuperseded(dec)) flags.push(`superseded_by=${dec.supersededBy}`);
        if (isExpired(dec)) flags.push('expired');
        mdLines.push(`  - [${flags.join(',')}/${dec.provenance}] ${dec.summary}`);
      }
    }
    if (extras.relays.openCount > 0 || extras.relays.claimedCount > 0) {
      mdLines.push(
        `- **🤝 Relays**: ${extras.relays.openCount} open, ${extras.relays.claimedCount} claimed`,
      );
      for (const b of [...extras.relays.openBatons, ...extras.relays.claimedBatons].slice(0, 5)) {
        const targetStr = b.target?.harness ? ` → ${b.target.harness}` : '';
        mdLines.push(
          `  - [${b.status}] \`${b.batonId}\` (${b.fromAgent.harness}${targetStr}): ${b.taskGoal}`,
        );
      }
    }
    if (recentSteps.length > 0) {
      mdLines.push('## Recent Steps');
      for (const st of recentSteps.slice(-6)) {
        const who = st.agent?.label || st.agent?.harness || st.source;
        mdLines.push(`- #${st.seq} [${who}] ${st.summary}`);
      }
    }

    return {
      generatedAt,
      seatId: VM_MACOS_SEAT_ID,
      seatInstanceId: floor.seatInstanceId,
      vmState,
      guestConnected: this.guestConnected,
      guestPermissions: { ...this.guestPermissions },
      activeApp: this.activeApp,
      floor,
      sharedFolders,
      pendingDelta: this.pendingVmDelta,
      pendingRewind,
      spatialFences,
      activeDirectives,
      membrane,
      recentSteps,
      ...(safeTree ? { processTree: safeTree } : {}),
      ...(safeExploration ? { exploration: safeExploration } : {}),
      ...(safeActiveMergeSlot ? { activeMergeSlot: safeActiveMergeSlot } : {}),
      activeAsk: extras.activeAsk ?? null,
      relays: extras.relays,
      verifiedDecisions,
      observedDecisions,
      attentionDecisions,
      markdown: mdLines.join('\n'),
    };
  }

  async handleGuestObserve(
    params: VmObserveParams = {},
    agent?: AgentSessionIdentity,
  ): Promise<VmObserveResult> {
    return this.vmObserve(this.principalId, params, agent);
  }

  async handleGuestAct(
    params: Partial<VmActParams> & { action: VmActAction },
    agent?: AgentSessionIdentity,
  ): Promise<VmActResult> {
    const floor = this.getFloorSnapshot();
    const resolved: VmActParams = {
      ...params,
      action: params.action,
      epoch:
        typeof params.epoch === 'number' && Number.isFinite(params.epoch)
          ? Math.floor(params.epoch)
          : floor.epoch,
      seatInstanceId:
        typeof params.seatInstanceId === 'string' && params.seatInstanceId.trim().length > 0
          ? params.seatInstanceId.trim()
          : floor.seatInstanceId,
      idempotencyKey:
        typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim().length > 0
          ? params.idempotencyKey.trim()
          : `bp_act_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    };
    return this.vmAct(this.principalId, resolved, agent);
  }

  async handleGuestExec(
    params: Partial<VmExecParams> & { command: string },
    agent?: AgentSessionIdentity,
  ): Promise<VmExecResult> {
    const floor = this.getFloorSnapshot();
    const resolved: VmExecParams = {
      ...params,
      command: params.command,
      epoch:
        typeof params.epoch === 'number' && Number.isFinite(params.epoch)
          ? Math.floor(params.epoch)
          : floor.epoch,
      seatInstanceId:
        typeof params.seatInstanceId === 'string' && params.seatInstanceId.trim().length > 0
          ? params.seatInstanceId.trim()
          : floor.seatInstanceId,
      idempotencyKey:
        typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim().length > 0
          ? params.idempotencyKey.trim()
          : `bp_exec_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    };
    return this.vmExec(this.principalId, resolved, agent);
  }

  async handleGuestAck(params: GuestAckParams = {}): Promise<GuestAckResult> {
    const floorBefore = this.getFloorSnapshot();
    if (!floorBefore.canAgentObserve) {
      return {
        ok: false,
        code: 'OBSERVATION_BLOCKED',
        message: `Cannot acknowledge while floor is in "${floorBefore.state}" state; wait for human handback`,
        floor: floorBefore,
        ackedDelta: false,
        ackedDirectiveIds: [],
        ackedDropIds: [],
        ackedCoEditIds: [],
        ackedRewindId: null,
        errors: [`Floor is in "${floorBefore.state}" state`],
      };
    }

    const ackAll = params.all === true;
    const errors: string[] = [];
    let ackedDelta = false;
    const ackedDirectiveIds: string[] = [];
    const ackedDropIds: string[] = [];
    const ackedCoEditIds: string[] = [];
    let ackedRewindId: string | null = null;

    // 1. HumanDelta acknowledgment
    const explicitDeltaVer =
      typeof params.deltaVersion === 'number' && Number.isFinite(params.deltaVersion)
        ? Math.floor(params.deltaVersion)
        : typeof params.delta === 'number' && Number.isFinite(params.delta)
          ? Math.floor(params.delta)
          : undefined;
    const targetDeltaVer =
      explicitDeltaVer !== undefined
        ? explicitDeltaVer
        : ackAll && floorBefore.state === 'Reconciling' && this.pendingVmDelta
          ? this.pendingVmDelta.deltaVersion
          : undefined;
    if (targetDeltaVer !== undefined) {
      const ackRes = await this.vmFloorAckDelta(this.principalId, {
        deltaVersion: targetDeltaVer,
        ...(typeof params.seatInstanceId === 'string' && params.seatInstanceId.trim()
          ? { seatInstanceId: params.seatInstanceId.trim() }
          : {}),
      });
      if (ackRes.ok) {
        ackedDelta = true;
      } else {
        errors.push(ackRes.message ?? ackRes.code ?? 'Failed to acknowledge delta');
      }
    }

    // 2. Spatial Directives
    const reqDirectives = [
      ...(Array.isArray(params.directiveIds) ? params.directiveIds : []),
      ...(Array.isArray(params.ackDirectiveIds) ? params.ackDirectiveIds : []),
      ...(ackAll ? this.getPendingSpatialDirectives().map((d) => d.id) : []),
    ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const uniqueDirectives = [...new Set(reqDirectives)];
    if (uniqueDirectives.length > 0) {
      const pendingBefore = new Set(this.getPendingSpatialDirectives().map((d) => d.id));
      this.ackDirectivesById(uniqueDirectives);
      for (const id of uniqueDirectives) {
        if (pendingBefore.has(id)) ackedDirectiveIds.push(id);
      }
    }

    // 3. Membrane Drops
    const pendingDropsBefore = this.membraneDrops.filter((d) => d.status === 'pending');
    const reqDrops = [
      ...(Array.isArray(params.dropIds) ? params.dropIds : []),
      ...(Array.isArray(params.ackDropIds) ? params.ackDropIds : []),
      ...(ackAll ? pendingDropsBefore.map((d) => d.id) : []),
    ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const uniqueDrops = [...new Set(reqDrops)];
    if (uniqueDrops.length > 0) {
      const pendingSet = new Set(pendingDropsBefore.map((d) => d.id));
      this.ackMembraneDropsById(uniqueDrops);
      for (const id of uniqueDrops) {
        if (pendingSet.has(id)) ackedDropIds.push(id);
      }
    }

    // 4. Co-Edit Diffs
    const pendingCoEditsBefore = this.coEditDiffs.filter((d) => d.status === 'pending');
    const reqCoEdits = [
      ...(Array.isArray(params.coEditIds) ? params.coEditIds : []),
      ...(Array.isArray(params.ackCoEditIds) ? params.ackCoEditIds : []),
      ...(ackAll ? pendingCoEditsBefore.map((d) => d.id) : []),
    ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const uniqueCoEdits = [...new Set(reqCoEdits)];
    if (uniqueCoEdits.length > 0) {
      const pendingSet = new Set(pendingCoEditsBefore.map((d) => d.id));
      this.ackCoEditDiffsById(uniqueCoEdits);
      for (const id of uniqueCoEdits) {
        if (pendingSet.has(id)) ackedCoEditIds.push(id);
      }
    }

    // 5. Pending Rewind Directive (blocked if rewindInProgress or recoveryRequired)
    const explicitRewindId =
      typeof params.rewindId === 'string' && params.rewindId.trim()
        ? params.rewindId.trim()
        : typeof params.ackRewindId === 'string' && params.ackRewindId.trim()
          ? params.ackRewindId.trim()
          : undefined;
    const pendingRewind = this.trajectoryStore.getPendingRewind();
    const targetRewindId =
      explicitRewindId ?? (ackAll && pendingRewind ? pendingRewind.rewindId : undefined);
    if (targetRewindId) {
      if (this.rewindInProgress || this.isRecoveryRequired()) {
        errors.push('Cannot acknowledge rewind while rewind is in progress or workspace recovery is required');
      } else if (this.ackRewindById(targetRewindId)) {
        ackedRewindId = targetRewindId;
      } else if (explicitRewindId) {
        errors.push(`Rewind "${explicitRewindId}" did not match current pending rewind`);
      }
    }

    return {
      ok: errors.length === 0,
      ...(errors.length > 0 ? { code: 'ACK_PARTIAL_ERROR', message: errors.join('; ') } : {}),
      floor: this.getFloorSnapshot(),
      ackedDelta,
      ackedDirectiveIds,
      ackedDropIds,
      ackedCoEditIds,
      ackedRewindId,
      errors,
    };
  }

  /**
   * Waits until the human finishes takeover and hands back control (`completeHumanHandoff`),
   * returning the sanitized `VmHumanDelta`. Used by `bp.need_human` with bounded timeout and
   * clean `AbortSignal` (`guest_cancel`) cancellation.
   */
  waitForHumanHandback(
    timeoutMs: number,
    abortSignal?: AbortSignal,
  ): Promise<HumanHandbackWaitResult> {
    const curFloor = this.getFloorSnapshot();
    if (abortSignal?.aborted) {
      return Promise.resolve({ status: 'cancelled', delta: null, floor: curFloor });
    }
    const clampedMs = Math.max(100, Math.min(600_000, Math.floor(timeoutMs)));
    return new Promise<HumanHandbackWaitResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (res: HumanHandbackWaitResult) => {
        if (settled) return;
        settled = true;
        this.handbackWaiters.delete(onWake);
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (abortSignal) {
          abortSignal.removeEventListener('abort', onAbort);
        }
        resolve(res);
      };

      const onWake = (res: {
        status: 'handback' | 'cancelled';
        delta: VmHumanDelta | null;
        floor: FloorSnapshot;
      }) => {
        finish(res);
      };

      const onAbort = () => {
        finish({ status: 'cancelled', delta: null, floor: this.getFloorSnapshot() });
      };

      this.handbackWaiters.add(onWake);
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => {
        finish({ status: 'timeout', delta: null, floor: this.getFloorSnapshot() });
      }, clampedMs);
      timer.unref?.();
    });
  }

  listOutbox(principalId: string): ApprovalTransaction[] {
    return this.approvalManager.listTransactions({
      principalId,
      seatId: VM_MACOS_SEAT_ID,
    });
  }

  getOutbox(txId: string, principalId: string): ApprovalTransaction | null {
    const tx = this.approvalManager.getTransaction(txId, principalId);
    return tx && tx.seatId === VM_MACOS_SEAT_ID ? tx : null;
  }

  private validateActAction(action: VmActAction): string | null {
    if (!action || typeof action !== 'object') return 'Missing action object';
    switch (action.kind) {
      case 'click':
      case 'double_click':
      case 'move':
        if (!Number.isFinite(action.x) || !Number.isFinite(action.y)) {
          return 'Coordinates x and y must be finite numbers';
        }
        return null;
      case 'drag':
        if (
          !Number.isFinite(action.fromX) ||
          !Number.isFinite(action.fromY) ||
          !Number.isFinite(action.toX) ||
          !Number.isFinite(action.toY)
        ) {
          return 'Drag coordinates must be finite numbers';
        }
        return null;
      case 'scroll':
        if (
          !Number.isFinite(action.x) ||
          !Number.isFinite(action.y) ||
          !Number.isFinite(action.deltaX) ||
          !Number.isFinite(action.deltaY)
        ) {
          return 'Scroll parameters must be finite numbers';
        }
        return null;
      case 'type':
        if (typeof action.text !== 'string' || action.text.length === 0 || action.text.length > MAX_TYPE_CHARS) {
          return `type.text must be a non-empty string (<= ${MAX_TYPE_CHARS} chars)`;
        }
        return null;
      case 'hotkey':
        if (
          typeof action.key !== 'string' ||
          action.key.length === 0 ||
          action.key.length > 64 ||
          (action.key !== ' ' && !action.key.trim())
        ) {
          return 'hotkey.key must be a non-empty string (<= 64 chars)';
        }
        return null;
      case 'open_app':
        if (typeof action.app !== 'string' || !action.app.trim() || action.app.length > 256) {
          return 'open_app.app must be a non-empty string (<= 256 chars)';
        }
        return null;
      case 'wait':
        if (!Number.isFinite(action.ms) || action.ms < 0 || action.ms > MAX_WAIT_ACTION_MS) {
          return `wait.ms must be between 0 and ${MAX_WAIT_ACTION_MS}`;
        }
        return null;
      default:
        return 'Unsupported VM action kind';
    }
  }

  private requirePrincipal(principalId: string): void {
    if (principalId !== this.principalId) {
      throw new BatonPassIpcErrorResponse(
        `Principal "${principalId}" does not own seat "${VM_MACOS_SEAT_ID}"`,
        -32003,
        'FORBIDDEN_PRINCIPAL',
      );
    }
  }

  private computeActOverlayCoords(action: VmActAction): {
    nx?: number;
    ny?: number;
    fromNx?: number;
    fromNy?: number;
  } {
    const w = this.displaySize?.width;
    const h = this.displaySize?.height;
    if (action.kind === 'click' || action.kind === 'double_click' || action.kind === 'move' || action.kind === 'scroll') {
      const nx = normalizeOverlayCoord(action.x, w);
      const ny = normalizeOverlayCoord(action.y, h);
      return nx !== undefined && ny !== undefined ? { nx, ny } : {};
    }
    if (action.kind === 'drag') {
      const fromNx = normalizeOverlayCoord(action.fromX, w);
      const fromNy = normalizeOverlayCoord(action.fromY, h);
      const nx = normalizeOverlayCoord(action.toX, w);
      const ny = normalizeOverlayCoord(action.toY, h);
      if (nx !== undefined && ny !== undefined) {
        return {
          nx,
          ny,
          ...(fromNx !== undefined && fromNy !== undefined ? { fromNx, fromNy } : {}),
        };
      }
    }
    return {};
  }

  private pushActivity(status: VmAgentOverlayActivityStatus, rawText: string): number {
    const id = this.activitySeq++;
    const text = sanitizeOverlayText(rawText, MAX_OVERLAY_TEXT_CHARS);
    this.activityRing.push({ id, status, text });
    if (this.activityRing.length > MAX_ACTIVITY_ITEMS) {
      this.activityRing = this.activityRing.slice(-MAX_ACTIVITY_ITEMS);
    }
    return id;
  }

  private updateActivity(id: number, status: VmAgentOverlayActivityStatus, rawText?: string): void {
    const item = this.activityRing.find((a) => a.id === id);
    if (!item) return;
    item.status = status;
    if (rawText !== undefined) {
      item.text = sanitizeOverlayText(rawText, MAX_OVERLAY_TEXT_CHARS);
    }
  }

  private snapshotActivity(): VmAgentOverlayActivityItem[] {
    return this.activityRing.slice(-MAX_ACTIVITY_ITEMS).map((a) => ({
      status: a.status,
      text: a.text,
    }));
  }

  private wakeHoverBrakeWaiters(reason: 'cleared' | 'takeover' | 'stopped'): void {
    for (const resolve of [...this.hoverBrakeWaiters]) {
      this.hoverBrakeWaiters.delete(resolve);
      resolve(reason);
    }
  }

  private wakePreviewWaiters(reason: 'hover_brake' | 'takeover' | 'stopped'): void {
    for (const resolve of [...this.previewInterruptWaiters]) {
      this.previewInterruptWaiters.delete(resolve);
      resolve(reason);
    }
  }

  private sleepInterruptible(
    ms: number,
  ): Promise<'elapsed' | 'hover_brake' | 'takeover' | 'stopped'> {
    if (ms <= 0) return Promise.resolve('elapsed');
    if (this.hoverBrakeActive) return Promise.resolve('hover_brake');
    const st = this.getFloorSnapshot().state;
    if (st === 'Human' || st === 'TakingOver') return Promise.resolve('takeover');
    if (st !== 'Agent') return Promise.resolve('stopped');
    return new Promise((resolve) => {
      const onInterrupt = (reason: 'hover_brake' | 'takeover' | 'stopped') => {
        clearTimeout(timer);
        this.previewInterruptWaiters.delete(onInterrupt);
        resolve(reason);
      };
      const timer = setTimeout(() => {
        this.previewInterruptWaiters.delete(onInterrupt);
        resolve('elapsed');
      }, ms);
      timer.unref?.();
      this.previewInterruptWaiters.add(onInterrupt);
    });
  }

  private async waitForHoverBrakeClear(
    principalId: string,
    expectedEpoch: number,
    expectedSeatInstanceId?: string,
  ): Promise<
    | { ok: true; snapshot: FloorSnapshot }
    | { ok: false; code: VmAgentErrorCode; message: string; snapshot?: FloorSnapshot }
  > {
    const deadline = Date.now() + this.hoverBrakeTimeoutMs;
    while (true) {
      const lease = this.arbiter.checkActLease(
        VM_MACOS_SEAT_ID,
        principalId,
        expectedEpoch,
        expectedSeatInstanceId,
      );
      if (!lease.allowed || !lease.snapshot) {
        const code: VmAgentErrorCode =
          lease.code === 'HUMAN_ACTIVE' || lease.code === 'TAKING_OVER'
            ? 'HUMAN_TAKEOVER_ACTIVE'
            : (lease.code ?? 'FLOOR_PREEMPTED');
        return {
          ok: false,
          code,
          message: lease.message ?? 'VM write lease revoked',
          snapshot: lease.snapshot,
        };
      }
      if (!this.hoverBrakeActive) {
        return { ok: true, snapshot: lease.snapshot };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          ok: false,
          code: 'ACTION_BLOCKED',
          message: 'Human pointer remained hovering over VM glass (hover soft-brake timeout)',
          snapshot: lease.snapshot,
        };
      }
      const reason = await new Promise<'cleared' | 'takeover' | 'stopped' | 'timeout'>((resolve) => {
        const onWake = (r: 'cleared' | 'takeover' | 'stopped') => {
          clearTimeout(timer);
          this.hoverBrakeWaiters.delete(onWake);
          resolve(r);
        };
        const timer = setTimeout(() => {
          this.hoverBrakeWaiters.delete(onWake);
          resolve('timeout');
        }, remaining);
        timer.unref?.();
        this.hoverBrakeWaiters.add(onWake);
      });
      if (reason === 'takeover') {
        return {
          ok: false,
          code: 'HUMAN_TAKEOVER_ACTIVE',
          message: 'Human took over while hover soft-brake was active',
          snapshot: this.getFloorSnapshot(),
        };
      }
      if (reason === 'stopped') {
        return {
          ok: false,
          code: 'SEAT_PAUSED',
          message: 'VM paused or stopped while hover soft-brake was active',
          snapshot: this.getFloorSnapshot(),
        };
      }
      if (reason === 'timeout') {
        return {
          ok: false,
          code: 'ACTION_BLOCKED',
          message: 'Human pointer remained hovering over VM glass (hover soft-brake timeout)',
          snapshot: this.getFloorSnapshot(),
        };
      }
    }
  }

  private async probeGuestPointSafe(x: number, y: number): Promise<VmGuiClickProbe | null> {
    try {
      const raw = await this.callGuest('guest.probe_point', { x, y }, 3_000);
      if (!raw || typeof raw !== 'object' || (raw.found !== true && raw.isPasswordField !== true)) {
        return null;
      }
      return raw as unknown as VmGuiClickProbe;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Gracefully degrade to ALLOW on older Guest Agent binaries that do not implement guest.probe_point (#211)
      if (/unknown method|method not found|unsupported|not implemented|unimplemented/i.test(msg)) {
        return null;
      }
      throw err;
    }
  }

  private rectToPixelBounds(rect: VmNormalizedRect): VmBounds | undefined {
    const ds = this.displaySize;
    if (!ds || !Number.isFinite(ds.width) || !Number.isFinite(ds.height) || ds.width <= 0 || ds.height <= 0) {
      return undefined;
    }
    return {
      x: Math.round(rect.nx * ds.width),
      y: Math.round(rect.ny * ds.height),
      width: Math.max(1, Math.round(rect.nw * ds.width)),
      height: Math.max(1, Math.round(rect.nh * ds.height)),
    };
  }

  private getPendingSpatialDirectives(): VmSpatialDirective[] {
    return this.getSpatialDirectives().filter((d) => d.status === 'pending');
  }

  private ackDirectivesById(ids: string[]): void {
    const idSet = new Set(ids.filter((id) => typeof id === 'string' && id.length > 0));
    if (idSet.size === 0) return;
    let changed = false;
    for (const d of this.spatialDirectives) {
      if (d.status === 'pending' && idSet.has(d.id)) {
        d.status = 'acknowledged';
        changed = true;
      }
    }
    if (changed) {
      this.emitSpatialState();
      this.notifyStateChange();
    }
  }

  private getLiveCoEditLocks(): VmCoEditLockItem[] {
    const nowTs = Date.now();
    const live = this.coEditLocks.filter((l) => l.expiresAt > nowTs);
    if (live.length !== this.coEditLocks.length) {
      this.coEditLocks = live;
    }
    return live;
  }

  private ackMembraneDropsById(ids: string[]): void {
    const idSet = new Set(ids.filter((id) => typeof id === 'string' && id.length > 0));
    if (idSet.size === 0) return;
    let changed = false;
    for (const d of this.membraneDrops) {
      if (d.status === 'pending' && idSet.has(d.id)) {
        d.status = 'acknowledged';
        changed = true;
      }
    }
    if (changed) {
      this.notifyStateChange();
    }
  }

  private ackRewindById(rewindId: string): boolean {
    const res = this.trajectoryStore.acknowledgeRewind(rewindId);
    if (res.acknowledged) {
      this.actIdem.clear();
      this.execIdem.clear();
      this.notifyStateChange();
    }
    return res.acknowledged;
  }

  private async drainGuestTrajectorySafe(timeoutMs = 2_000): Promise<RawGuestTrajectoryEvent[]> {
    try {
      const raw = await this.callGuest('guest.drain_trajectory', { clear: true }, timeoutMs);
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.events)) {
        return [];
      }
      return raw.events as RawGuestTrajectoryEvent[];
    } catch {
      // Gracefully degrade on older Guest Agent binaries lacking guest.drain_trajectory or transient disconnects (#271)
      return [];
    }
  }

  private async drainPreTakeoverTrajectorySafe(
    expectedEpoch: number,
    expectedInstanceId: string,
    takeoverStartedAt: number,
  ): Promise<void> {
    if (!this.guestConnected || this.getVmState() !== 'running') return;
    const events = await this.drainGuestTrajectorySafe(1_500);
    if (events.length === 0 || !this.trajectoryStore.isRecordingEnabled()) return;
    const snap = this.getFloorSnapshot();
    if (snap.epoch !== expectedEpoch || snap.seatInstanceId !== expectedInstanceId) {
      return;
    }
    const preEvents: RawGuestTrajectoryEvent[] = [];
    const postEvents: RawGuestTrajectoryEvent[] = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (typeof ev.timestamp === 'number' && Number.isFinite(ev.timestamp) && ev.timestamp >= takeoverStartedAt) {
        postEvents.push(ev);
      } else {
        preEvents.push(ev);
      }
    }
    let changed = false;
    if (preEvents.length > 0) {
      this.pruneRecentAgentActions();
      const rec = this.trajectoryStore.recordGuestEvents(preEvents, {
        floorState: 'Agent',
        handoffDrain: false,
        recentAgentActions: this.recentAgentActions,
      });
      if (rec.length > 0) changed = true;
    }
    if (postEvents.length > 0) {
      const rec = this.trajectoryStore.recordGuestEvents(postEvents, {
        floorState: 'Human',
        handoffDrain: true,
        takeoverStartedAt,
      });
      if (rec.length > 0) changed = true;
    }
    if (changed) {
      this.notifyStateChange();
    }
  }

  private pruneRecentAgentActions(now = Date.now()): void {
    const cutoff = now - 5_000;
    if (this.recentAgentActions.length > 0) {
      this.recentAgentActions = this.recentAgentActions
        .filter((a) => a.timestamp >= cutoff)
        .slice(-32);
    }
  }

  private recordRecentAgentAction(action: VmActAction): void {
    const now = Date.now();
    this.pruneRecentAgentActions(now);
    switch (action.kind) {
      case 'click':
        this.recentAgentActions.push({
          kind: action.button === 'right' ? 'right_click' : 'click',
          timestamp: now,
          point: { x: Math.round(action.x), y: Math.round(action.y) },
        });
        break;
      case 'double_click':
        this.recentAgentActions.push({
          kind: 'double_click',
          timestamp: now,
          point: { x: Math.round(action.x), y: Math.round(action.y) },
        });
        break;
      case 'drag':
        this.recentAgentActions.push({
          kind: 'drag',
          timestamp: now,
          point: { x: Math.round(action.fromX), y: Math.round(action.fromY) },
          toPoint: { x: Math.round(action.toX), y: Math.round(action.toY) },
        });
        break;
      case 'scroll':
        this.recentAgentActions.push({
          kind: 'scroll',
          timestamp: now,
          point: { x: Math.round(action.x), y: Math.round(action.y) },
        });
        break;
      case 'type':
        this.recentAgentActions.push({ kind: 'type', timestamp: now });
        break;
      case 'hotkey': {
        const mods = Array.isArray(action.modifiers) && action.modifiers.length > 0
          ? `${action.modifiers.join('+')}+`
          : '';
        this.recentAgentActions.push({
          kind: 'hotkey',
          timestamp: now,
          hotkey: `${mods}${action.key}`,
        });
        break;
      }
      case 'open_app':
        this.recentAgentActions.push({
          kind: 'open_app',
          timestamp: now,
          appName: action.app,
        });
        break;
      default:
        break;
    }
  }

  private recordAgentActStep(
    action: VmActAction,
    probedMeta: {
      appName?: string | null;
      role?: string;
      label?: string;
      privacyRedacted?: boolean;
    } | null,
    agent?: AgentSessionIdentity,
  ): void {
    if (!this.trajectoryStore.isRecordingEnabled()) return;
    if (action.kind === 'wait' || action.kind === 'move') return;

    const appName = probedMeta?.appName ?? this.activeApp;
    const agentField = agent ? { agent } : {};
    switch (action.kind) {
      case 'click':
        this.trajectoryStore.recordStep({
          source: 'agent',
          kind: action.button === 'right' ? 'right_click' : 'click',
          appName,
          targetRole: probedMeta?.role,
          targetLabel: probedMeta?.label,
          point: { x: Math.round(action.x), y: Math.round(action.y) },
          privacyRedacted: probedMeta?.privacyRedacted === true,
          ...agentField,
        });
        break;
      case 'double_click':
        this.trajectoryStore.recordStep({
          source: 'agent',
          kind: 'double_click',
          appName,
          targetRole: probedMeta?.role,
          targetLabel: probedMeta?.label,
          point: { x: Math.round(action.x), y: Math.round(action.y) },
          privacyRedacted: probedMeta?.privacyRedacted === true,
          ...agentField,
        });
        break;
      case 'drag':
        this.trajectoryStore.recordStep({
          source: 'agent',
          kind: 'drag',
          appName,
          point: { x: Math.round(action.fromX), y: Math.round(action.fromY) },
          toPoint: { x: Math.round(action.toX), y: Math.round(action.toY) },
          ...agentField,
        });
        break;
      case 'scroll':
        this.trajectoryStore.recordStep({
          source: 'agent',
          kind: 'scroll',
          appName,
          point: { x: Math.round(action.x), y: Math.round(action.y) },
          ...agentField,
        });
        break;
      case 'type':
        // NEVER record raw typed text; zero-length redaction when last focus was sensitive (#271)
        this.trajectoryStore.recordStep({
          source: 'agent',
          kind: 'type_summary',
          appName,
          charCount: this.lastPrivacyRedacted ? 0 : action.text.length,
          privacyRedacted: this.lastPrivacyRedacted,
          ...agentField,
        });
        break;
      case 'hotkey': {
        const mods = Array.isArray(action.modifiers) && action.modifiers.length > 0
          ? `${action.modifiers.join('+')}+`
          : '';
        this.trajectoryStore.recordStep({
          source: 'agent',
          kind: 'hotkey',
          appName,
          hotkey: this.lastPrivacyRedacted ? undefined : `${mods}${action.key}`,
          privacyRedacted: this.lastPrivacyRedacted,
          ...agentField,
        });
        break;
      }
      case 'open_app':
        this.trajectoryStore.recordStep({
          source: 'agent',
          kind: 'open_app',
          appName: action.app,
          ...agentField,
        });
        break;
    }
    this.notifyStateChange();
  }

  private ackCoEditDiffsById(ids: string[]): void {
    const cleanIds = ids.filter((id) => typeof id === 'string' && id.length > 0);
    if (cleanIds.length === 0) return;
    const idSet = new Set(cleanIds);
    let changed = false;
    for (const d of this.coEditDiffs) {
      if (d.status === 'pending' && idSet.has(d.id)) {
        d.status = 'acknowledged';
        changed = true;
      }
    }
    try {
      this.onAckCoEditDiffs?.(cleanIds);
    } catch {}
    if (changed) {
      this.notifyStateChange();
    }
  }

  private async probeGuestRegionSafe(bounds: VmBounds): Promise<{
    controls: VmSpatialRegionControl[];
    privacyRedacted: boolean;
  }> {
    try {
      const raw = await this.callGuest(
        'guest.probe_region',
        {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
        },
        3_000,
      );
      if (!raw || typeof raw !== 'object') {
        return { controls: [], privacyRedacted: false };
      }
      let privacyRedacted = raw.privacyRedacted === true;
      const rawList = Array.isArray(raw.controls)
        ? raw.controls
        : Array.isArray(raw.controlsInBox)
          ? raw.controlsInBox
          : [];
      const controls: VmSpatialRegionControl[] = [];
      for (const item of rawList) {
        if (controls.length >= MAX_REGION_CONTROLS) break;
        if (!item || typeof item !== 'object') continue;
        const c = item as Record<string, unknown>;
        if (typeof c.role !== 'string' || !c.role) continue;
        const rawBounds = c.bounds as Record<string, unknown> | undefined;
        if (
          !rawBounds ||
          typeof rawBounds.x !== 'number' ||
          typeof rawBounds.y !== 'number' ||
          typeof rawBounds.width !== 'number' ||
          typeof rawBounds.height !== 'number' ||
          !Number.isFinite(rawBounds.x) ||
          !Number.isFinite(rawBounds.y) ||
          !Number.isFinite(rawBounds.width) ||
          !Number.isFinite(rawBounds.height)
        ) {
          continue;
        }
        const rawLabel = typeof c.label === 'string' ? c.label : undefined;
        const rawTitle = typeof c.title === 'string' ? c.title : undefined;
        const rawAppName =
          typeof c.appName === 'string'
            ? c.appName
            : typeof raw.appName === 'string'
              ? raw.appName
              : undefined;
        const sensitive =
          /AXSecureTextField/i.test(c.role) ||
          Boolean(rawAppName && SENSITIVE_WINDOW_APP_RE.test(rawAppName)) ||
          Boolean(rawLabel && SENSITIVE_TEXT_CONTROL_RE.test(rawLabel)) ||
          Boolean(rawTitle && SENSITIVE_TEXT_CONTROL_RE.test(rawTitle));
        if (sensitive) {
          privacyRedacted = true;
          controls.push({
            role: c.role,
            bounds: {
              x: Math.round(rawBounds.x),
              y: Math.round(rawBounds.y),
              width: Math.max(0, Math.round(rawBounds.width)),
              height: Math.max(0, Math.round(rawBounds.height)),
            },
            ...(typeof c.enabled === 'boolean' ? { enabled: c.enabled } : {}),
          });
          continue;
        }
        const label = rawLabel ? sanitizeOverlayText(rawLabel, 80) : undefined;
        const title = rawTitle ? sanitizeOverlayText(rawTitle, 80) : undefined;
        controls.push({
          role: c.role,
          ...(label ? { label } : {}),
          ...(title ? { title } : {}),
          bounds: {
            x: Math.round(rawBounds.x),
            y: Math.round(rawBounds.y),
            width: Math.max(0, Math.round(rawBounds.width)),
            height: Math.max(0, Math.round(rawBounds.height)),
          },
          ...(typeof c.enabled === 'boolean' ? { enabled: c.enabled } : {}),
        });
      }
      return { controls, privacyRedacted };
    } catch {
      // Best-effort: older Guest Agents without guest.probe_region or transient errors degrade cleanly to empty list
      return { controls: [], privacyRedacted: false };
    }
  }

  private notifySpatialFenceBlocked(decision: VmSpatialGeofenceDecision): void {
    const safeReason = sanitizeOverlayText(decision.reason || '电子围栏拦截', 120);
    const nx =
      decision.attemptedPoint !== undefined
        ? (normalizeOverlayCoord(decision.attemptedPoint.x, this.displaySize?.width) ?? 0.5)
        : 0.5;
    const ny =
      decision.attemptedPoint !== undefined
        ? (normalizeOverlayCoord(decision.attemptedPoint.y, this.displaySize?.height) ?? 0.5)
        : 0.5;
    this.pushActivity('error', `⛔ 电子围栏拦截: ${safeReason}`);
    this.emitVisibleOverlay({
      nx,
      ny,
      preview: false,
      spotlight: false,
      kind: 'hold',
      badge: `⛔ 电子围栏拦截 · ${safeReason}`,
    });
    this.emitSpatialState({
      flashBlocked: {
        nx,
        ny,
        reason: safeReason,
      },
    });
  }

  private emitSpatialState(extra?: { flashBlocked?: { nx: number; ny: number; reason: string } }): void {
    if (!this.onSpatialStateChange) return;
    const payload: VmSpatialOverlayPayload = {
      fences: this.spatialFences.slice(0, MAX_SPATIAL_FENCES).map((f) => ({
        id: f.id,
        kind: f.kind,
        rect: { ...f.rect },
        ...(f.label ? { label: f.label } : {}),
      })),
      directives: this.spatialDirectives.slice(0, MAX_SPATIAL_DIRECTIVES).map((d) => ({
        id: d.id,
        rect: { ...d.rect },
        instruction: d.instruction,
        status: d.status,
      })),
      ...(extra?.flashBlocked ? { flashBlocked: extra.flashBlocked } : {}),
    };
    try {
      this.onSpatialStateChange(payload);
    } catch {}
  }

  private emitVisibleOverlay(opts: {
    nx?: number;
    ny?: number;
    fromNx?: number;
    fromNy?: number;
    pulse?: boolean;
    doublePulse?: boolean;
    preview?: boolean;
    hoverBrake?: boolean;
    spotlight?: boolean;
    targetRect?: VmAgentOverlayTargetRect;
    kind: VmAgentOverlayKind;
    actionPhase?: VmOverlayActionPhase;
    badge: string;
  }): void {
    if (!this.onOverlayEvent) return;
    // Privacy guard: NEVER emit a visible Agent overlay while Human holds control or seat is Paused (#199)
    const floor = this.getFloorSnapshot();
    if (!floor.canAgentObserve) return;
    const payload: VmAgentOverlayPayload = {
      visible: true,
      clear: false,
      ...(opts.nx !== undefined && opts.ny !== undefined ? { nx: opts.nx, ny: opts.ny } : {}),
      ...(opts.fromNx !== undefined && opts.fromNy !== undefined
        ? { fromNx: opts.fromNx, fromNy: opts.fromNy }
        : {}),
      ...(opts.pulse !== undefined ? { pulse: opts.pulse } : {}),
      ...(opts.doublePulse !== undefined ? { doublePulse: opts.doublePulse } : {}),
      ...(opts.preview !== undefined ? { preview: opts.preview } : {}),
      ...(opts.hoverBrake !== undefined ? { hoverBrake: opts.hoverBrake } : {}),
      ...(opts.spotlight !== undefined ? { spotlight: opts.spotlight } : {}),
      ...(opts.targetRect ? { targetRect: opts.targetRect } : {}),
      kind: opts.kind,
      ...(opts.actionPhase ? { actionPhase: opts.actionPhase } : {}),
      badge: sanitizeOverlayText(opts.badge, MAX_OVERLAY_TEXT_CHARS),
      activity: this.snapshotActivity(),
    };
    try {
      this.onOverlayEvent(payload);
    } catch {}
  }

  private clearOverlay(clearHistory: boolean): void {
    if (clearHistory) {
      this.activityRing = [];
    } else {
      for (const item of this.activityRing) {
        if (item.status === 'active' || item.status === 'hold') {
          item.status = 'error';
        }
      }
    }
    if (!this.onOverlayEvent) return;
    try {
      this.onOverlayEvent({ visible: false, clear: true, kind: 'clear' });
    } catch {}
  }

  private setAgentActionText(text: string | null): void {
    if (this.agentActionText === text) return;
    this.agentActionText = text;
    this.notifyStateChange();
  }

  private notifyStateChange(): void {
    try {
      this.onStateChange?.();
    } catch {}
  }
}
