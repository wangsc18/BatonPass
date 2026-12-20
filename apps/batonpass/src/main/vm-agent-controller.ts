import crypto from 'node:crypto';
import type {
  ApprovalTransaction,
  FloorSnapshot,
  FolderChangeWatchItem,
  SharedFolderGrant,
  VmActAction,
  VmActParams,
  VmActResult,
  VmAgentErrorCode,
  VmAgentStatusResult,
  VmAppInfo,
  VmAxNode,
  VmCommandRiskAssessment,
  VmDisplaySize,
  VmExecParams,
  VmExecResult,
  VmFloorAckDeltaParams,
  VmFloorAckDeltaResult,
  VmFolderChangePublicItem,
  VmGuestPermissions,
  VmHumanDelta,
  VmLifecycleState,
  VmObserveChannel,
  VmObserveParams,
  VmObserveResult,
  VmScreenshotInfo,
  VmSharedFolderPublicView,
  VmWindowInfo,
} from '@batonpass/protocol';
import {
  ApprovalManager,
  BatonPassIpcErrorResponse,
  canonicalizeJson,
  FloorArbiter,
  type HoldReleaseOutcome,
} from '@batonpass/core';
import { assessVmCommandRisk } from '@batonpass/policy';

export const VM_MACOS_SEAT_ID = 'vm_macos';
export const VM_EXEC_POLICY_VERSION = 'vm-command-policy-v1';
export const VM_GUEST_SHARED_ROOT = '/Volumes/My Shared Files';

const DEFAULT_HOLD_TIMEOUT_MS = 60_000;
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

const VALID_OBSERVE_CHANNELS = new Set<VmObserveChannel>(['screenshot', 'windows', 'ax', 'apps']);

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

export interface VmAgentOverlayPayload {
  visible: boolean;
  clear?: boolean;
  nx?: number;
  ny?: number;
  fromNx?: number;
  fromNy?: number;
  pulse?: boolean;
  doublePulse?: boolean;
  kind?: VmAgentOverlayKind;
  badge?: string;
  activity?: VmAgentOverlayActivityItem[];
}

export type VmGuestRpcCaller = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
) => Promise<Record<string, unknown>>;

export type VmCommandRiskEvaluator = (
  command: string,
  cwd?: string,
) => VmCommandRiskAssessment;

export interface VmAgentControllerOptions {
  principalId?: string;
  holdTimeoutMs?: number;
  getVmState: () => VmLifecycleState;
  getEnabledFolders: () => SharedFolderGrant[];
  getFolderChanges: () => FolderChangeWatchItem[];
  callGuest: VmGuestRpcCaller;
  assessCommandRisk?: VmCommandRiskEvaluator;
  onHoldCreated?: (tx: ApprovalTransaction, trustedUiNonce: string) => void;
  onHoldResolved?: (tx: ApprovalTransaction) => void;
  onCancelPendingHolds?: () => void;
  onOverlayEvent?: (payload: VmAgentOverlayPayload) => void;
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
  let clean = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [re, repl] of OVERLAY_SECRET_PATTERNS) {
    clean = clean.replace(re, repl);
  }
  if (clean.length <= limit) return clean;
  return limit > 1 ? `${clean.slice(0, limit - 1)}…` : clean.slice(0, limit);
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
export class VmAgentController {
  readonly arbiter: FloorArbiter;
  readonly approvalManager: ApprovalManager;
  private readonly principalId: string;
  private readonly holdTimeoutMs: number;
  private readonly getVmState: () => VmLifecycleState;
  private readonly getEnabledFolders: () => SharedFolderGrant[];
  private readonly getFolderChanges: () => FolderChangeWatchItem[];
  private readonly callGuest: VmGuestRpcCaller;
  private readonly assessCommandRisk: VmCommandRiskEvaluator;
  private readonly onOverlayEvent?: (payload: VmAgentOverlayPayload) => void;
  private readonly onStateChange?: () => void;

  private readonly actIdem = new VmIdempotencyStore<VmActResult>();
  private readonly execIdem = new VmIdempotencyStore<VmExecResult>();

  private guestConnected = false;
  private guestPermissions: VmGuestPermissions = { accessibility: false, screenRecording: false };
  private displaySize: VmDisplaySize | undefined;
  private activeApp: string | null = null;
  private lastKnownApps: string[] = [];
  private preTakeoverActiveApp: string | null = null;
  private preTakeoverApps: string[] = [];
  private pendingVmDelta: VmHumanDelta | null = null;
  private agentActionText: string | null = null;
  private activitySeq = 1;
  private activityRing: Array<{ id: number; status: VmAgentOverlayActivityStatus; text: string }> = [];

  constructor(opts: VmAgentControllerOptions) {
    this.principalId = opts.principalId ?? 'agent-default';
    this.holdTimeoutMs = opts.holdTimeoutMs ?? DEFAULT_HOLD_TIMEOUT_MS;
    this.getVmState = opts.getVmState;
    this.getEnabledFolders = opts.getEnabledFolders;
    this.getFolderChanges = opts.getFolderChanges;
    this.callGuest = opts.callGuest;
    this.assessCommandRisk = opts.assessCommandRisk ?? assessVmCommandRisk;
    this.onOverlayEvent = opts.onOverlayEvent;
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

  getPendingVmDelta(): VmHumanDelta | null {
    const snap = this.getFloorSnapshot();
    return snap.canAgentObserve ? this.pendingVmDelta : null;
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
      this.activeApp = null;
      this.approvalManager.cancelForSeat(VM_MACOS_SEAT_ID, 'seat_closed');
      this.clearOverlay(false);
    }
    this.notifyStateChange();
  }

  onVmStartedFresh(): void {
    this.actIdem.clear();
    this.execIdem.clear();
    this.pendingVmDelta = null;
    this.agentActionText = null;
    this.activeApp = null;
    this.lastKnownApps = [];
    this.preTakeoverActiveApp = null;
    this.preTakeoverApps = [];
    this.arbiter.unregisterSeat(VM_MACOS_SEAT_ID);
    this.arbiter.registerSeat({
      seatId: VM_MACOS_SEAT_ID,
      seatInstanceId: `vm_${crypto.randomUUID()}`,
      principalId: this.principalId,
      initialState: 'Agent',
    });
    this.clearOverlay(true);
    this.notifyStateChange();
  }

  onVmPaused(reason = 'vm_paused'): void {
    this.agentActionText = null;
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
    this.guestConnected = false;
    this.guestPermissions = { accessibility: false, screenRecording: false };
    this.displaySize = undefined;
    this.activeApp = null;
    this.lastKnownApps = [];
    this.pendingVmDelta = null;
    this.agentActionText = null;
    this.arbiter.pauseSeat(VM_MACOS_SEAT_ID, reason, 'seat_closed');
    this.clearOverlay(true);
    this.notifyStateChange();
  }

  /**
   * Synchronously revokes Agent observation & write leases, cancels all pending VM Commit Card HOLDs,
   * clears host Agent visual overlay, and transitions `vm_macos` into `Human` (privacy-blinded).
   */
  beginHumanTakeover(): FloorSnapshot {
    this.preTakeoverActiveApp = this.activeApp;
    this.preTakeoverApps = [...this.lastKnownApps];
    this.pendingVmDelta = null;
    this.agentActionText = null;

    const begin = this.arbiter.beginTakeover(VM_MACOS_SEAT_ID, 'manual_button');
    const confirmed = this.arbiter.confirmTakeover(
      VM_MACOS_SEAT_ID,
      begin.snapshot.epoch,
      begin.focusSeq,
    );
    this.clearOverlay(true);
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

    // Best-effort post-handoff snapshot (ONLY after human explicitly clicked Handoff!)
    if (this.guestConnected && this.getVmState() === 'running') {
      try {
        const obs = await this.callGuest(
          'guest.observe',
          { want: ['apps', 'windows'] },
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
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Handoff superseded')) {
          throw err;
        }
        // Never fail human handoff if guest agent is offline or slow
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

    const summaryParts: string[] = [];
    if (afterActiveApp && afterActiveApp !== this.preTakeoverActiveApp) {
      summaryParts.push(
        this.preTakeoverActiveApp
          ? `前景应用 ${this.preTakeoverActiveApp} → ${afterActiveApp}`
          : `当前应用 ${afterActiveApp}`,
      );
    }
    if (changedApps.length > 0) {
      summaryParts.push(`应用变化: ${changedApps.slice(0, 4).join(', ')}`);
    }
    if (totalFolderChangedCount > 0) {
      summaryParts.push(`共享目录改动 ${totalFolderChangedCount} 处`);
    }
    const summary = summaryParts.length > 0 ? summaryParts.join('；') : '人类已完成接管并交还控制权';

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
    };
    this.pendingVmDelta = delta;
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
    };
  }

  async vmObserve(principalId: string, params: VmObserveParams = {}): Promise<VmObserveResult> {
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

    const wantRaw = Array.isArray(params.want) && params.want.length > 0
      ? params.want
      : (['screenshot', 'windows', 'apps'] as VmObserveChannel[]);
    const want = [...new Set(wantRaw.filter((c) => VALID_OBSERVE_CHANNELS.has(c)))];
    const maxWidth =
      typeof params.maxWidth === 'number' && Number.isFinite(params.maxWidth)
        ? Math.max(MIN_MAX_WIDTH, Math.min(MAX_MAX_WIDTH, Math.round(params.maxWidth)))
        : DEFAULT_MAX_WIDTH;

    const startEpoch = lease.snapshot.epoch;
    const startInstanceId = lease.snapshot.seatInstanceId;
    const obsActId = this.pushActivity('active', '观察虚拟桌面');
    this.emitVisibleOverlay({
      kind: 'observe',
      badge: 'Agent · 观察虚拟桌面',
    });

    let raw: Record<string, unknown>;
    try {
      raw = await this.callGuest('guest.observe', { want, maxWidth }, 15_000);
    } catch (err) {
      const mapped = classifyGuestRpcError(err);
      this.updateActivity(obsActId, 'error', `观察失败 (${mapped.code})`);
      this.emitVisibleOverlay({
        kind: 'observe',
        badge: `Agent · 观察失败 (${mapped.code})`,
      });
      throw new BatonPassIpcErrorResponse(mapped.message, -32010, mapped.code, {
        snapshot: this.getFloorSnapshot(),
      });
    }

    // Post-RPC privacy double-check: discard screenshot/AX/windows if Human took over while observe was in flight!
    const postLease = this.arbiter.checkObserveLease(VM_MACOS_SEAT_ID, principalId);
    if (
      !postLease.allowed ||
      !postLease.snapshot ||
      postLease.snapshot.epoch !== startEpoch ||
      postLease.snapshot.seatInstanceId !== startInstanceId
    ) {
      throw new BatonPassIpcErrorResponse(
        'VM observation aborted: floor state or epoch changed during capture',
        -32010,
        postLease.code ?? 'OBSERVATION_BLOCKED',
        { snapshot: postLease.snapshot ?? this.getFloorSnapshot(), pendingDelta: null },
      );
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

    this.updateActivity(obsActId, 'done', '观察虚拟桌面');
    this.emitVisibleOverlay({
      kind: 'observe',
      badge: 'Agent · 已观察虚拟桌面',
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
      pendingDelta: this.pendingVmDelta,
    };
    return result;
  }

  async vmAct(principalId: string, params: VmActParams): Promise<VmActResult> {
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
    let actEntryId: number | null = null;
    this.setAgentActionText(subtitle);
    try {
      // Pre-dispatch lease re-check
      const pre = this.arbiter.checkActLease(
        VM_MACOS_SEAT_ID,
        principalId,
        params.epoch,
        params.seatInstanceId,
      );
      if (!pre.allowed || !pre.snapshot) {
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
          code: pre.code ?? 'FLOOR_PREEMPTED',
          message: pre.message ?? 'VM write lease revoked before dispatch',
          snapshot: pre.snapshot,
          pendingDelta: pre.snapshot?.canAgentObserve ? this.pendingVmDelta : null,
        };
      }

      actEntryId = this.pushActivity('active', subtitle);
      this.emitVisibleOverlay({
        ...coords,
        pulse: params.action.kind === 'click',
        doublePulse: params.action.kind === 'double_click',
        kind: actOverlayKind,
        badge: `Agent · ${subtitle}`,
      });

      const rpcTimeout =
        params.action.kind === 'wait'
          ? Math.min(MAX_WAIT_ACTION_MS, Math.max(0, params.action.ms)) + 5_000
          : params.action.kind === 'drag'
            ? Math.min(5_000, params.action.durationMs ?? 500) + 10_000
            : 15_000;

      await this.callGuest('guest.act', { action: params.action }, rpcTimeout);
      if (actEntryId !== null) {
        this.updateActivity(actEntryId, 'done', subtitle);
        this.emitVisibleOverlay({
          ...coords,
          pulse: false,
          doublePulse: false,
          kind: actOverlayKind,
          badge: `Agent · ${subtitle}`,
        });
      }
      const postSnap = this.getFloorSnapshot();
      const result: VmActResult = {
        ok: true,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: postSnap.seatInstanceId,
        epoch: postSnap.epoch,
        idempotencyKey: params.idempotencyKey,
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
        this.emitVisibleOverlay({
          ...coords,
          pulse: false,
          doublePulse: false,
          kind: actOverlayKind,
          badge: `Agent · ${subtitle} 失败`,
        });
      }
      const snap = this.getFloorSnapshot();
      return {
        ok: false,
        seatId: VM_MACOS_SEAT_ID,
        seatInstanceId: snap.seatInstanceId,
        epoch: snap.epoch,
        idempotencyKey: params.idempotencyKey,
        code: mapped.code,
        message: mapped.message,
        snapshot: snap,
      };
    } finally {
      this.setAgentActionText(null);
    }
  }

  async vmExec(principalId: string, params: VmExecParams): Promise<VmExecResult> {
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
    if (risk.decision === 'HOLD') {
      execEntryId = this.pushActivity('hold', `待审批: ${safeCmdPreview}`);
      this.emitVisibleOverlay({
        kind: 'hold',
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
              : 'APPROVAL_CANCELLED';
        const snap = this.getFloorSnapshot();
        if (execEntryId !== null && snap.canAgentObserve) {
          this.updateActivity(execEntryId, 'error', `审批未通过: ${safeCmdPreview}`);
          this.emitVisibleOverlay({
            kind: 'hold',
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
    }

    // 3. Execute via VSOCK guest.exec
    this.setAgentActionText(`执行命令: ${safeCmdPreview}`);
    if (execEntryId !== null) {
      this.updateActivity(execEntryId, 'active', `执行命令: ${safeCmdPreview}`);
    } else {
      execEntryId = this.pushActivity('active', `执行命令: ${safeCmdPreview}`);
    }
    this.emitVisibleOverlay({
      kind: 'exec',
      badge: `Agent · 执行命令: ${safeCmdPreview}`,
    });
    const t0 = Date.now();
    try {
      const raw = await this.callGuest(
        'guest.exec',
        {
          command: params.command,
          ...(params.cwd ? { cwd: params.cwd } : {}),
          timeoutMs,
        },
        timeoutMs + 5_000,
      );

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

      if (execEntryId !== null) {
        const failed = timedOut || (exitCode !== null && exitCode !== 0);
        this.updateActivity(
          execEntryId,
          failed ? 'error' : 'done',
          failed ? `命令退出(${exitCode ?? 'timeout'}): ${safeCmdPreview}` : `执行命令: ${safeCmdPreview}`,
        );
        this.emitVisibleOverlay({
          kind: 'exec',
          badge: failed
            ? `Agent · 命令退出(${exitCode ?? 'timeout'}): ${safeCmdPreview}`
            : `Agent · 完成命令: ${safeCmdPreview}`,
        });
      }

      const postSnap = this.getFloorSnapshot();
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
          badge: `Agent · 命令失败: ${safeCmdPreview}`,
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

  private emitVisibleOverlay(opts: {
    nx?: number;
    ny?: number;
    fromNx?: number;
    fromNy?: number;
    pulse?: boolean;
    doublePulse?: boolean;
    kind: VmAgentOverlayKind;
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
      kind: opts.kind,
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
