import crypto from 'node:crypto';
import { app, ipcMain, screen, type BrowserWindow, type IpcMainEvent } from 'electron';
import type {
  ActParams,
  ActResult,
  ApprovalDecisionInput,
  ApprovalTransaction,
  BatonPassBackend,
  FloorAckDeltaParams,
  FloorAckDeltaResult,
  FloorStatusParams,
  FloorStatusResult,
  FloorWaitParams,
  FloorWaitResult,
  HumanDelta,
  ObserveParams,
  ObserveResult,
  OutboxGetParams,
  OutboxGetResult,
  OutboxListParams,
  OutboxListResult,
  ProcessTreeState,
  SeatCloseParams,
  SeatCloseResult,
  SeatOpenParams,
  SeatOpenResult,
  SeatPolicyConfig,
  SeatSummary,
  StewardPublicSnapshot,
  TakeoverTrigger,
  VmActParams,
  VmActResult,
  VmAgentStatusResult,
  VmExecParams,
  VmExecResult,
  VmFloorAckDeltaParams,
  VmFloorAckDeltaResult,
  VmLifecycleState,
  VmLiveActionState,
  VmMicPermissionStatus,
  VmObserveParams,
  VmObserveResult,
} from '@batonpass/protocol';
import {
  ActionIdempotencyStore,
  ApprovalManager,
  BatonPassIpcErrorResponse,
  diffFormSnapshots,
  FloorArbiter,
  sanitizeUrl,
} from '@batonpass/core';
import {
  ActionExecutionError,
  LeaseRevokedError,
  type AgentCursorEvent,
  type MembraneInputEvent,
} from './cdp-driver.js';
import { activateAppByPidAsync, getFrontmostAppPidAsync } from './clipboard-guard.js';
import { boundsEqual, GlassWindowHost, type ViewportBounds } from './glass-window-host.js';
import type { L4GateHost } from './l4-host.js';
import { MiniHudHost } from './mini-hud-host.js';
import { BATONPASS_UI_ORIGIN } from './protocol-scheme.js';
import {
  createManagedSeat,
  DEFAULT_GLASS_HEIGHT,
  DEFAULT_GLASS_WIDTH,
  getWebContentsUrlSafe,
  type ManagedSeat,
} from './seat-factory.js';
import type { ChromeUserAgentProfile } from './ua-hardening.js';
import type { TraySeatSummary } from './tray-state.js';
import {
  computeDisplayModeTransition,
  MINI_HUD_PREVIEW_WIDTH,
  normalizeCursorRatio,
  type GlassDisplayMode,
  type WindowPoint,
} from './window-mode.js';
import {
  isPublicHostnameForSessionAllow,
  selectSeatForNullWebContentsProxyAuth,
} from './write-precheck.js';

const FIELD_DISPLAY_NAMES: Record<string, string> = {
  customer: '客户',
  item: '品项',
  amount: '金额',
  note: '备注',
};

function formatHumanDeltaSummary(delta: HumanDelta | null): string | null {
  if (!delta) return null;
  const parts: string[] = [];
  for (const ch of delta.changed.slice(0, 3)) {
    const label = FIELD_DISPLAY_NAMES[ch.identity.name] ?? (ch.identity.name || ch.identity.id || '字段');
    const before = (ch.before ?? '').slice(0, 20);
    const after = (ch.after ?? '').slice(0, 24);
    parts.push(before ? `${label} ${before} → ${after}` : `${label} = ${after}`);
  }
  for (const ad of delta.added.slice(0, Math.max(0, 3 - parts.length))) {
    const label = FIELD_DISPLAY_NAMES[ad.identity.name] ?? (ad.identity.name || ad.identity.id || '字段');
    parts.push(`新增 ${label}=${(ad.after ?? '').slice(0, 20)}`);
  }
  if (parts.length === 0) {
    return delta.urlChanged ? '页面已跳转' : '无表单改动';
  }
  return parts.join('，');
}

export type GlassSurfaceKind = 'web' | 'macos';

export interface GlassVmDisplaySnapshot {
  state: VmLifecycleState;
  installed: boolean;
  hasSavedState: boolean;
  docked: boolean;
  humanTakeover: boolean;
  hoverBrake?: boolean;
  spatialTool?: 'none' | 'steer' | 'allowFence' | 'denyFence';
  spatialFenceCount?: number;
  spatialDirectiveCount?: number;
  pendingDirectiveCount?: number;
  membraneDropCount?: number;
  coEditLockCount?: number;
  coEditBadge?: string | null;
  timelineStepCount?: number;
  timelineCheckpointCount?: number;
  trajectoryRecordingEnabled?: boolean;
  trajectoryRecordingStatus?: 'off' | 'on' | 'pending_stop' | 'unknown';
  treeThumbnailsEnabled?: boolean;
  pendingAskCount?: number;
  activeAskSummary?: {
    askId: string;
    kind: 'choice' | 'need_human';
    question: string;
    agentLabel?: string;
  } | null;
  openRelayCount?: number;
  claimedRelayCount?: number;
  audioOutputEnabled?: boolean;
  microphoneEnabled?: boolean;
  micPermission?: VmMicPermissionStatus;
  recoveryRequired?: boolean;
  recoveryReason?: string | null;
  liveAction?: VmLiveActionState | null;
  processTreeOpen?: boolean;
  processTree?: ProcessTreeState | null;
  processTreeNodeCount?: number;
  processTreeBranchCount?: number;
  hasCandidateDraft?: boolean;
  pendingRewind?: {
    rewindId: string;
    targetLabel: string;
    targetSeq: number;
    instruction?: string;
  } | null;
  vmHostPid?: number | null;
  floorState?: 'Agent' | 'TakingOver' | 'Human' | 'Reconciling' | 'Paused';
  floorEpoch?: number;
  hasActiveHold?: boolean;
  guestConnected?: boolean;
  guestPermissions?: { accessibility: boolean; screenRecording: boolean };
  guestToolsReady?: boolean;
  agentActionText?: string | null;
  handoffNotice?: string | null;
  /** M0-2: explicitly true when persisting human edit/ask decision failed (NEVER silently swallowed). */
  handoffRecordWriteFailed?: boolean;
  handoffRecordError?: string | null;
  activeFolderCount: number;
  folderChangedCount: number;
  macosVersion?: string;
  cpuCount?: number;
  memoryBytes?: number;
  progress?: { phase: 'downloading' | 'installing'; fraction: number; message: string } | null;
  errorMessage?: string | null;
  /** Stage 8A (#406): Sanitized Tree Steward public snapshot (policy, task scopes, impact map, active run, audit). */
  steward?: StewardPublicSnapshot | null;
}

export type GlassVmUiActionKind =
  | 'open_studio'
  | 'open_handoff'
  | 'open_collab_desk'
  | 'show_guest_agent_guide'
  | 'focus_active_ask'
  | 'send_clipboard'
  | 'start_vm'
  | 'pause_vm'
  | 'resume_vm'
  | 'suspend_vm'
  | 'stop_vm'
  | 'restart_vm'
  | 'detach_vm'
  | 'redock_vm'
  | 'toggle_microphone'
  | 'takeover'
  | 'handoff'
  | 'spatial_tool_steer'
  | 'spatial_tool_allow'
  | 'spatial_tool_deny'
  | 'spatial_clear'
  | 'membrane_drop_picker'
  | 'open_timeline'
  | 'toggle_process_tree'
  | 'open_process_tree'
  | 'exit_process_tree'
  | 'mark_here'
  | 'create_checkpoint'
  | 'toggle_trajectory_recording'
  | 'export_trajectory_jsonl';

/**
 * Narrow capability interface exposing ONLY the 5 formal MCP VM tools (plus read-only outbox lookup)
 * to `BatonPassIpcServer` — strictly excludes host paths, folder grants, clipboard, lifecycle install/expand/snapshot,
 * and human-only approval decisions (#181).
 */
export interface VmAgentBridge {
  vmStatus(principalId: string): Promise<VmAgentStatusResult>;
  vmObserve(principalId: string, params: VmObserveParams): Promise<VmObserveResult>;
  vmAct(principalId: string, params: VmActParams): Promise<VmActResult>;
  vmExec(principalId: string, params: VmExecParams): Promise<VmExecResult>;
  vmFloorAckDelta(
    principalId: string,
    params: VmFloorAckDeltaParams,
  ): Promise<VmFloorAckDeltaResult>;
  listVmOutbox?(principalId: string): ApprovalTransaction[];
  getVmOutbox?(txId: string, principalId: string): ApprovalTransaction | null;
}

export interface GlassDockViewportEvent {
  activeSurface: GlassSurfaceKind;
  displayMode: GlassDisplayMode;
  viewport: ViewportBounds | null;
  pinnedOnTop: boolean;
  forceOrderFront?: boolean;
}

const VALID_GLASS_VM_UI_ACTIONS = new Set<GlassVmUiActionKind>([
  'open_studio',
  'open_handoff',
  'open_collab_desk',
  'show_guest_agent_guide',
  'focus_active_ask',
  'send_clipboard',
  'start_vm',
  'pause_vm',
  'resume_vm',
  'suspend_vm',
  'stop_vm',
  'restart_vm',
  'detach_vm',
  'redock_vm',
  'toggle_microphone',
  'takeover',
  'handoff',
  'spatial_tool_steer',
  'spatial_tool_allow',
  'spatial_tool_deny',
  'spatial_clear',
  'membrane_drop_picker',
  'open_timeline',
  'toggle_process_tree',
  'open_process_tree',
  'exit_process_tree',
  'mark_here',
  'create_checkpoint',
  'toggle_trajectory_recording',
  'export_trajectory_jsonl',
]);

export interface SeatManagerOptions {
  l4Host: L4GateHost;
  policyConfig: SeatPolicyConfig;
  maxConcurrentSeats?: number;
  windowSize?: { width: number; height: number };
  uaProfile?: ChromeUserAgentProfile;
  vmBridge?: VmAgentBridge;
  onTraySummaryChange?: (summary: TraySeatSummary) => void;
  onOpenVmStudio?: () => void;
  onVmUiAction?: (action: GlassVmUiActionKind) => void;
  onOpenVmMoreMenu?: (win: BrowserWindow, anchor?: { x: number; y: number }) => void;
  onDockViewportChange?: (ev: GlassDockViewportEvent) => void;
}

const MAX_SEATS_DEFAULT = 8;

interface QuickSiteEntry {
  label: string;
  url: string;
}

function deriveQuickSites(policyConfig: SeatPolicyConfig): QuickSiteEntry[] {
  const out: QuickSiteEntry[] = [];
  for (const site of policyConfig.sites) {
    if (site.siteId === 'github') {
      out.push({ label: 'GitHub', url: 'https://github.com/trending' });
    } else if (site.siteId === 'notion') {
      out.push({ label: 'Notion', url: 'https://www.notion.so' });
    } else if (site.siteId === 'figma') {
      out.push({ label: 'Figma', url: 'https://www.figma.com/community' });
    } else if (site.allowedOrigins.length > 0) {
      const origin = site.allowedOrigins[0]!;
      const isQuote = site.siteId === 'controlled-quote-demo' || site.siteId === 'quote-demo';
      out.push({
        label: isQuote ? '受控报价单' : site.siteId,
        url: isQuote ? `${origin}/quote` : origin,
      });
    }
  }
  return out;
}

function inferShortTitleFromUrl(rawUrl?: string, fallback?: string): string {
  if (!rawUrl) return fallback ?? '新标签页';
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    if (h === 'github.com' || h.endsWith('.github.com')) return 'GitHub';
    if (h === 'www.notion.so' || h === 'notion.so' || h.endsWith('.notion.site')) return 'Notion';
    if (h === 'www.figma.com' || h === 'figma.com') return 'Figma';
    if (u.pathname.startsWith('/quote')) return '报价单';
    return h.slice(0, 22);
  } catch {
    return fallback ?? '新标签页';
  }
}

export class SeatManager implements BatonPassBackend {
  readonly arbiter: FloorArbiter;
  readonly approvalManager: ApprovalManager;
  private readonly idempotency = new ActionIdempotencyStore();
  private readonly l4Host: L4GateHost;
  private readonly policyConfig: SeatPolicyConfig;
  private readonly quickSites: QuickSiteEntry[];
  private readonly maxConcurrentSeats: number;
  private readonly windowSize: { width: number; height: number };
  private readonly uaProfile?: ChromeUserAgentProfile;
  private readonly vmBridge?: VmAgentBridge;
  private readonly onTraySummaryChange?: (summary: TraySeatSummary) => void;
  private readonly onOpenVmStudio?: () => void;
  private readonly onVmUiAction?: (action: GlassVmUiActionKind) => void;
  private readonly onOpenVmMoreMenu?: (win: BrowserWindow, anchor?: { x: number; y: number }) => void;
  private readonly onDockViewportChange?: (ev: GlassDockViewportEvent) => void;

  private primaryHost: GlassWindowHost | null = null;
  private creatingHostPromise: Promise<GlassWindowHost> | null = null;
  private miniHud: MiniHudHost | null = null;
  private creatingMiniHudPromise: Promise<MiniHudHost> | null = null;
  private savedMiniHudPosition: WindowPoint | null = null;
  private displayMode: GlassDisplayMode = 'hidden';
  private activeSurface: GlassSurfaceKind = 'web';
  private pinnedOnTop = true;
  private vmFolderChangedCount = 0;
  private vmDisplay: GlassVmDisplaySnapshot | null = null;
  private miniPreviewTimer: ReturnType<typeof setInterval> | null = null;
  private miniPreviewInFlight = false;
  private readonly hostByGlassWcId = new Map<number, GlassWindowHost>();
  private readonly seats = new Map<string, ManagedSeat>();
  private readonly seatBySeatWcId = new Map<number, ManagedSeat>();
  private readonly seatByMembraneWcId = new Map<number, ManagedSeat>();
  private readonly seatByCommitWcId = new Map<number, ManagedSeat>();
  private nextSeatSeq = 1;
  private ipcInstalled = false;
  private newTabInFlight = false;
  private mcpReady = false;
  private lastHostFrontPid: number | null = null;
  private frontCaptureInFlight = false;
  private frontSamplerTimer: ReturnType<typeof setInterval> | null = null;
  private unpinnedDockRaiseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: SeatManagerOptions) {
    this.l4Host = opts.l4Host;
    this.policyConfig = opts.policyConfig;
    this.quickSites = deriveQuickSites(opts.policyConfig);
    this.maxConcurrentSeats = opts.maxConcurrentSeats ?? MAX_SEATS_DEFAULT;
    this.windowSize = opts.windowSize ?? { width: DEFAULT_GLASS_WIDTH, height: DEFAULT_GLASS_HEIGHT };
    this.uaProfile = opts.uaProfile;
    this.vmBridge = opts.vmBridge;
    this.onTraySummaryChange = opts.onTraySummaryChange;
    this.onOpenVmStudio = opts.onOpenVmStudio;
    this.onVmUiAction = opts.onVmUiAction;
    this.onOpenVmMoreMenu = opts.onOpenVmMoreMenu;
    this.onDockViewportChange = opts.onDockViewportChange;

    this.approvalManager = new ApprovalManager({
      onTransactionResolved: (tx) => {
        const seat = this.seats.get(tx.seatId);
        if (seat) {
          // Remove resolved tx from any queued commit-card entries
          seat.commitCardQueue = seat.commitCardQueue.filter((item) => item.tx.txId !== tx.txId);
          if (seat.activeCommitTxId === tx.txId) {
            this.advanceCommitCardQueue(seat);
          }
          // After human approves/rejects Commit Card (and no seat remains interactive/held), return focus to prior host app
          if ((tx.status === 'approved' || tx.status === 'rejected') && seat.activeCommitTxId === null) {
            void this.restoreHostFocusIfIdle();
          }
        }
        this.emitTraySummary();
      },
    });

    this.arbiter = new FloorArbiter({
      onCancelPendingHolds: (seatId, reason) => {
        const seat = this.seats.get(seatId);
        if (seat) {
          seat.commitCardQueue.length = 0;
        }
        this.approvalManager.cancelForSeat(seatId, reason);
        if (seat) this.hideCommitCard(seat);
      },
      onStateChange: (snapshot) => {
        const seat = this.seats.get(snapshot.seatId);
        if (seat) this.pushGlassState(seat);
      },
    });
  }

  installHostHandlers(): void {
    if (this.ipcInstalled) return;
    this.ipcInstalled = true;

    // Capture initial external host frontmost app PID & refresh whenever BatonPass loses focus (zero TCC)
    void this.captureHostFrontAppIfExternal();
    app.on('browser-window-blur', () => {
      const t = setTimeout(() => {
        void this.captureHostFrontAppIfExternal();
      }, 120);
      t.unref?.();
    });

    // Null-webContents proxy 407 fallback strictly for ServiceWorker / SharedWorker / preconnect requests (#79 #2).
    // When `webContents !== null`, returns immediately so ONLY per-seat `seatView.webContents.on('login')`
    // invokes the one-time callback (mathematically impossible to double-invoke!).
    app.on('login', (event, webContents, details, authInfo, callback) => {
      if (webContents !== null || event.defaultPrevented) return;
      if (!authInfo.isProxy || !this.l4Host.isHealthy()) return;
      const addr = this.l4Host.getAddress();
      if (authInfo.host !== addr.host || authInfo.port !== addr.port) return;

      event.preventDefault();
      let answered = false;
      const reply = (user?: string, pass?: string) => {
        if (answered) return;
        answered = true;
        if (user !== undefined) callback(user, pass);
        else callback();
      };
      if (!details.firstAuthAttempt) {
        console.error(`[batonpass:login] null-wc proxy 407 retry denied (url=${sanitizeUrl(details.url)})`);
        reply();
        return;
      }

      const candidates = [...this.seats.values()]
        .filter((s) => !s.closed && !s.seatView.webContents.isDestroyed())
        .map((s) => {
          const rawPage = getWebContentsUrlSafe(s.seatView.webContents);
          const pageUrl =
            rawPage && rawPage !== 'about:blank' && !rawPage.startsWith('data:') ? rawPage : undefined;
          return {
            seat: s,
            seatId: s.seatId,
            principalId: s.principalId,
            osProcessId: s.seatView.webContents.getOSProcessId(),
            pageUrl,
            isAllowlisted: () => {
              const floor = this.arbiter.getSnapshot(s.seatId);
              return s.policyEngine.isUrlAllowlisted(details.url, floor?.state, pageUrl);
            },
          };
        });

      const selected = selectSeatForNullWebContentsProxyAuth({
        requestUrl: details.url,
        requestPid: details.pid,
        policyMode: this.policyConfig.mode ?? 'strict',
        activeSeatId: this.primaryHost?.coordinator.getActiveSeatId() ?? null,
        seats: candidates,
      });

      if (!selected) {
        console.error(
          `[batonpass:login] null-wc proxy 407 denied (pid=${details.pid} url=${sanitizeUrl(details.url)})`,
        );
        reply();
        return;
      }
      reply(selected.seat.seatId, selected.seat.proxyToken);
    });

    // Single verified IPC entry point for membrane pointer/wheel takeover (strictly active tab in 'full' mode ONLY, #71 #2 / #100)
    ipcMain.on('batonpass:membrane:input', (event: IpcMainEvent, raw: unknown) => {
      if (this.displayMode !== 'full') return;
      const seat = this.seatByMembraneWcId.get(event.sender.id);
      if (!seat || seat.closed) return;
      if (!seat.glassHost.coordinator.isIpcAllowedForSeat(seat.seatId)) return;
      if (
        !event.senderFrame ||
        event.senderFrame !== seat.membraneView.webContents.mainFrame ||
        !event.senderFrame.url.startsWith(`${BATONPASS_UI_ORIGIN}/membrane.html`)
      ) {
        return;
      }
      const input = this.parseMembraneInput(raw, seat);
      if (!input) return;
      const trigger: TakeoverTrigger = input.kind === 'wheel' ? 'overlay_wheel' : 'overlay_pointer';
      void this.handleHumanTakeover(seat, trigger, input);
    });

    // Single verified IPC entry point for Mini-HUD PiP panel (strictly non-approval actions ONLY, #100 #3)
    ipcMain.on('batonpass:mini:action', (event: IpcMainEvent, raw: unknown) => {
      if (this.displayMode !== 'mini') return;
      if (!this.miniHud || this.miniHud.closed || this.miniHud.window.isDestroyed()) return;
      if (event.sender.id !== this.miniHud.window.webContents.id) return;
      if (
        !event.senderFrame ||
        event.senderFrame !== this.miniHud.window.webContents.mainFrame ||
        !event.senderFrame.url.startsWith(`${BATONPASS_UI_ORIGIN}/mini-hud.html`)
      ) {
        return;
      }
      const payload = raw as { action?: string; delta?: number } | null;
      const action = payload?.action;
      if (action === 'expand') {
        void this.setDisplayMode('full');
      } else if (action === 'hide') {
        void this.setDisplayMode('hidden');
      } else if (action === 'takeover') {
        void this.handleMiniHudTakeover();
      } else if (action === 'cycle_tab' && (payload?.delta === -1 || payload?.delta === 1)) {
        this.cycleActiveTabFromMiniHud(payload.delta);
      }
    });

    // Single verified IPC entry point for shared multi-tab glass chrome (Codex Q7 / #71 / #100)
    ipcMain.on('batonpass:glass:action', (event: IpcMainEvent, raw: unknown) => {
      if (this.displayMode !== 'full') return;
      const host = this.hostByGlassWcId.get(event.sender.id);
      if (!host || host.closed || host.window.isDestroyed()) return;
      if (
        !event.senderFrame ||
        event.senderFrame !== host.window.webContents.mainFrame ||
        !event.senderFrame.url.startsWith(`${BATONPASS_UI_ORIGIN}/glass.html`)
      ) {
        return;
      }
      const payload = raw as {
        action?: string;
        seatId?: string;
        direction?: string;
        url?: string;
        host?: string;
        surface?: string;
        vmAction?: string;
        anchor?: { x?: unknown; y?: unknown };
      } | null;
      const action = payload?.action;

      if (action === 'enter_mini') {
        void this.setDisplayMode('mini');
        return;
      }
      if (action === 'hide_window') {
        void this.setDisplayMode('hidden');
        return;
      }
      if (action === 'open_vm_studio') {
        this.onOpenVmStudio?.();
        return;
      }
      if (action === 'select_surface') {
        if (payload?.surface === 'macos') {
          void this.activateMacosSurface({ revealWindow: false });
        } else if (payload?.surface === 'web') {
          this.activateWebSurface();
        }
        return;
      }
      if (
        action === 'vm_action' &&
        typeof payload?.vmAction === 'string' &&
        VALID_GLASS_VM_UI_ACTIONS.has(payload.vmAction as GlassVmUiActionKind)
      ) {
        const vmAct = payload.vmAction as GlassVmUiActionKind;
        if (vmAct === 'takeover') {
          void this.captureHostFrontAppIfExternal();
        }
        if (vmAct === 'open_studio') {
          this.onOpenVmStudio?.();
        } else {
          this.onVmUiAction?.(vmAct);
        }
        return;
      }
      if (action === 'open_vm_more_menu') {
        if (this.activeSurface !== 'macos') return;
        let anchor: { x: number; y: number } | undefined;
        if (
          payload?.anchor &&
          typeof payload.anchor === 'object' &&
          typeof payload.anchor.x === 'number' &&
          typeof payload.anchor.y === 'number' &&
          Number.isFinite(payload.anchor.x) &&
          Number.isFinite(payload.anchor.y)
        ) {
          anchor = {
            x: Math.max(0, Math.min(4096, Math.round(payload.anchor.x))),
            y: Math.max(0, Math.min(4096, Math.round(payload.anchor.y))),
          };
        }
        this.onOpenVmMoreMenu?.(host.window, anchor);
        return;
      }
      if (action === 'focus_process_tree_input') {
        if (this.isMacosProcessTreeInteractive()) {
          this.syncMacosProcessTreeFocus(host, { focusNow: true });
        }
        return;
      }
      if (action === 'toggle_pin') {
        this.setGlassAlwaysOnTop(!this.pinnedOnTop);
        return;
      }
      if (action === 'switch_tab' && typeof payload?.seatId === 'string') {
        this.activateWebSurface(payload.seatId);
        return;
      }
      if (action === 'close_tab' && typeof payload?.seatId === 'string') {
        if (!host.coordinator.hasTab(payload.seatId)) return;
        const target = this.seats.get(payload.seatId);
        if (target) void this.seatClose(target.principalId, { seatId: target.seatId });
        return;
      }
      if (action === 'new_tab') {
        void this.handleNewTabAction(host, typeof payload?.url === 'string' ? payload.url : undefined);
        return;
      }
      if (action === 'close_window') {
        void this.closeHostWindowSeats(host);
        return;
      }

      const activeId = host.coordinator.getActiveSeatId();
      const seat = activeId ? this.seats.get(activeId) : undefined;
      if (!seat || seat.closed) return;

      if (action === 'allow_host_session' && typeof payload?.host === 'string') {
        void this.handleAllowHostForSession(seat, payload.host);
        return;
      }

      if (action === 'takeover') {
        void this.handleHumanTakeover(seat, 'manual_button', null);
      } else if (action === 'handoff') {
        void this.handleHumanHandoff(seat);
      } else if (action === 'close') {
        void this.seatClose(seat.principalId, { seatId: seat.seatId });
      } else if (action === 'history') {
        const floor = this.arbiter.getSnapshot(seat.seatId);
        if (!floor || floor.state !== 'Human' || seat.handoffInFlight || seat.seatView.webContents.isDestroyed()) return;
        const nav = seat.seatView.webContents.navigationHistory;
        if (payload?.direction === 'back' && nav.canGoBack()) {
          nav.goBack();
        } else if (payload?.direction === 'forward' && nav.canGoForward()) {
          nav.goForward();
        } else if (payload?.direction === 'reload') {
          seat.seatView.webContents.reload();
        }
        this.pushGlassState(seat);
      } else if (action === 'navigate' && typeof payload?.url === 'string') {
        const floor = this.arbiter.getSnapshot(seat.seatId);
        if (!floor || floor.state !== 'Human' || seat.handoffInFlight || seat.seatView.webContents.isDestroyed()) return;
        const targetUrl = payload.url.trim();
        let parsedNav: URL | null = null;
        try { parsedNav = new URL(targetUrl); } catch {}
        if (!parsedNav || (parsedNav.protocol !== 'https:' && parsedNav.protocol !== 'http:')) {
          this.pushGlassState(seat, `已拦截非法协议地址：${targetUrl.slice(0, 48)}`);
          return;
        }
        const rawPage = getWebContentsUrlSafe(seat.seatView.webContents);
        const pageUrl = rawPage && rawPage !== 'about:blank' && !rawPage.startsWith('data:') ? rawPage : undefined;
        const verdict = seat.policyEngine.evaluate({
          seatId: seat.seatId,
          seatInstanceId: seat.seatInstanceId,
          principalId: seat.principalId,
          url: targetUrl,
          method: 'GET',
          resourceType: 'mainFrame',
          actorState: 'Human',
          pageUrl,
          tainted: seat.tainted,
        });
        if (verdict.decision !== 'ALLOW') {
          let blockedLabel = targetUrl;
          try { blockedLabel = new URL(targetUrl).hostname || targetUrl; } catch {}
          this.handleMainFrameBlocked(seat, {
            host: blockedLabel,
            url: targetUrl,
            reason: verdict.ruleId,
          });
          return;
        }
        const wasBlank = (() => {
          const cur = seat.seatView.webContents.getURL();
          return !cur || cur === 'about:blank' || cur.startsWith('data:');
        })();
        if (seat.autoTitle) {
          seat.title = inferShortTitleFromUrl(targetUrl, seat.title);
        }
        void seat.seatView.webContents.loadURL(targetUrl).then(() => {
          if (wasBlank && !seat.seatView.webContents.isDestroyed()) {
            try { seat.seatView.webContents.navigationHistory.clear(); } catch {}
          }
          this.pushGlassState(seat);
        }).catch((err) => {
          this.pushGlassState(
            seat,
            `跳转失败：${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
    });

    // Single verified IPC entry point for trusted Commit Card decisions (strictly active tab in 'full' mode ONLY, Codex Q3 #6-7 / #71 #2 / #100)
    ipcMain.on('batonpass:commit:decision', (event: IpcMainEvent, raw: unknown) => {
      if (this.displayMode !== 'full') return;
      const seat = this.seatByCommitWcId.get(event.sender.id);
      if (!seat || seat.closed) return;
      if (!seat.glassHost.coordinator.isIpcAllowedForSeat(seat.seatId)) return;
      if (
        !event.senderFrame ||
        event.senderFrame !== seat.commitCardView.webContents.mainFrame ||
        !event.senderFrame.url.startsWith(`${BATONPASS_UI_ORIGIN}/commit-card.html`)
      ) {
        return;
      }
      const input = raw as ApprovalDecisionInput | null;
      if (!input || typeof input.txId !== 'string' || seat.activeCommitTxId !== input.txId) {
        return;
      }
      const tx = this.approvalManager.getTransaction(input.txId);
      if (!tx || tx.seatId !== seat.seatId) return;
      this.approvalManager.resolveDecision(input);
    });
  }

  /** Called when L4 utilityProcess dies unexpectedly: pause all seats fail-closed, never fall back to direct. */
  handleL4WorkerDied(code: number | null): void {
    this.approvalManager.cancelAll('policy_revoked');
    for (const seat of this.seats.values()) {
      if (seat.closed) continue;
      seat.commitCardQueue.length = 0;
      this.arbiter.pauseSeat(seat.seatId, `l4_worker_exited_${code ?? 'unknown'}`, 'policy_revoked');
      this.applyNonInteractiveWindowState(seat);
      void seat.driver.setFocusEmulation(false).catch(() => {});
      this.hideCommitCard(seat);
      this.pushGlassState(seat);
    }
  }

  getManagedSeat(seatId: string): ManagedSeat | undefined {
    return this.seats.get(seatId);
  }

  setMcpReady(ready: boolean): void {
    this.mcpReady = ready;
    this.emitTraySummary();
  }

  getDisplayMode(): GlassDisplayMode {
    return this.displayMode;
  }

  getActiveSurface(): GlassSurfaceKind {
    return this.activeSurface;
  }

  /** Verifies that an incoming Electron IPC event originates strictly from the trusted Glass mainFrame (`glass.html`). */
  isTrustedGlassMainFrame(senderId: number, senderFrame: unknown): boolean {
    if (this.displayMode !== 'full') return false;
    const host = this.hostByGlassWcId.get(senderId);
    if (!host || host.closed || host.window.isDestroyed()) return false;
    const frame = senderFrame as { url?: string } | null | undefined;
    if (!frame || frame !== (host.window.webContents.mainFrame as unknown)) return false;
    return typeof frame.url === 'string' && frame.url.startsWith(`${BATONPASS_UI_ORIGIN}/glass.html`);
  }

  private isVmActiveRunning(): boolean {
    const st = this.vmDisplay?.state;
    return st === 'running' || st === 'paused' || st === 'starting' || st === 'suspending';
  }

  private emitDockViewportChange(opts?: { forceOrderFront?: boolean }): void {
    if (!this.onDockViewportChange) return;
    const host = this.primaryHost;
    const viewport =
      host && !host.closed && !host.window.isDestroyed() ? host.getViewportScreenBounds() : null;
    try {
      this.onDockViewportChange({
        activeSurface: this.activeSurface,
        displayMode: this.displayMode,
        viewport,
        pinnedOnTop: this.pinnedOnTop,
        ...(opts?.forceOrderFront ? { forceOrderFront: true } : {}),
      });
    } catch {}
  }

  private scheduleUnpinnedDockRaise(): void {
    if (this.unpinnedDockRaiseTimer) {
      clearTimeout(this.unpinnedDockRaiseTimer);
      this.unpinnedDockRaiseTimer = null;
    }
    if (this.pinnedOnTop || this.activeSurface !== 'macos' || this.displayMode !== 'full') {
      return;
    }
    this.unpinnedDockRaiseTimer = setTimeout(() => {
      this.unpinnedDockRaiseTimer = null;
      if (this.pinnedOnTop || this.activeSurface !== 'macos' || this.displayMode !== 'full') {
        return;
      }
      this.emitDockViewportChange({ forceOrderFront: true });
    }, 60);
    this.unpinnedDockRaiseTimer.unref?.();
  }

  private isMacosProcessTreeInteractive(): boolean {
    return (
      this.activeSurface === 'macos' &&
      this.displayMode === 'full' &&
      Boolean(this.vmDisplay?.processTreeOpen)
    );
  }

  /**
   * Synchronizes Electron Glass window focusability when the inline Process Tree view opens/closes
   * on the macOS surface. Glass normally stays `focusable: false` in Agent/VM desktop modes so it
   * never steals OS focus, but MUST become focusable while the inline Process Tree is open so
   * `<input>` fields (multi-node merge instructions, branch directives, quick node edit) accept
   * keyboard & IME input on macOS.
   */
  private syncMacosProcessTreeFocus(
    host: GlassWindowHost,
    opts?: { focusNow?: boolean },
  ): void {
    if (host.closed || host.window.isDestroyed()) return;
    if (this.isMacosProcessTreeInteractive()) {
      host.window.setFocusable(true);
      if (opts?.focusNow) {
        if (typeof host.window.focus === 'function') {
          host.window.focus();
        }
        if (typeof host.window.webContents?.focus === 'function') {
          host.window.webContents.focus();
        }
      }
      return;
    }
    const activeSeatId = host.coordinator.getActiveSeatId();
    const activeWebState =
      this.activeSurface === 'web' && activeSeatId
        ? this.arbiter.getSnapshot(activeSeatId)?.state
        : null;
    if (activeWebState !== 'Human' && activeWebState !== 'TakingOver') {
      host.window.setFocusable(false);
    }
  }

  /** Receives display-only macOS VM summary for the first-class 🖥 macOS tab (zero MCP/VM control exposure, #154). */
  updateVmDisplaySnapshot(snapshot: GlassVmDisplaySnapshot): void {
    const wasInteractive = this.isMacosProcessTreeInteractive();
    this.vmDisplay = snapshot;
    this.vmFolderChangedCount =
      typeof snapshot.folderChangedCount === 'number' && Number.isFinite(snapshot.folderChangedCount)
        ? Math.max(0, Math.floor(snapshot.folderChangedCount))
        : 0;
    const nowInteractive = this.isMacosProcessTreeInteractive();
    const host = this.primaryHost;
    if (host && !host.closed && !host.window.isDestroyed()) {
      if (wasInteractive !== nowInteractive) {
        this.syncMacosProcessTreeFocus(host, { focusNow: !wasInteractive && nowInteractive });
      }
      this.pushGlassStateForHost(host);
    }
    this.emitDockViewportChange();
  }

  /** Switches main Glass window to the first-class 🖥 macOS tab, pausing any active Human Web tab & hiding Web views (#154). */
  async activateMacosSurface(opts?: { revealWindow?: boolean }): Promise<void> {
    const host = await this.getOrCreateGlassHost();
    const shouldReveal = opts?.revealWindow !== false;
    this.pauseActiveHumanSeatForParking(host, 'switched_to_macos');
    this.activeSurface = 'macos';
    if (shouldReveal || this.displayMode === 'hidden') {
      this.stopMiniPreviewLoop();
      this.miniHud?.hide();
      this.revealGlassWindowSync(host);
      this.displayMode = 'full';
    }
    this.syncMacosProcessTreeFocus(host);
    this.syncTabVisibility(host);
    this.pushGlassStateForHost(host);
    this.emitDockViewportChange();
    this.emitTraySummary();
  }

  /** Switches main Glass window back to Web tabs (keeping docked macOS VM running invisibly in background, #154). */
  activateWebSurface(targetSeatId?: string): void {
    const host = this.primaryHost;
    if (!host || host.closed || host.window.isDestroyed()) return;
    const wasMacos = this.activeSurface === 'macos';
    this.activeSurface = 'web';
    if (targetSeatId) {
      this.switchActiveTab(host, targetSeatId);
    }
    // Always re-show Web views & push glass state when returning from macOS surface even if targetSeatId was already active
    if (wasMacos || !targetSeatId) {
      this.syncTabVisibility(host);
      this.pushGlassStateForHost(host);
    }
    this.emitDockViewportChange();
  }

  isGlassAlwaysOnTop(): boolean {
    return this.pinnedOnTop;
  }

  /** UI-only topbar badge counter for shared-folder changes (zero VM control or MCP exposure, #134). */
  setVmFolderChangeBadge(count: number): void {
    const next = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    if (next === this.vmFolderChangedCount) return;
    this.vmFolderChangedCount = next;
    const host = this.primaryHost;
    if (host && !host.closed && !host.window.isDestroyed()) {
      this.pushGlassStateForHost(host);
    }
  }

  setGlassAlwaysOnTop(pinned: boolean): boolean {
    this.pinnedOnTop = Boolean(pinned);
    const host = this.primaryHost;
    if (host && !host.closed && !host.window.isDestroyed()) {
      host.pinnedOnTop = this.pinnedOnTop;
      if (this.displayMode === 'full') {
        host.setPinnedOnTop(this.pinnedOnTop);
      }
      this.pushGlassStateForHost(host);
    }
    this.emitDockViewportChange();
    this.emitTraySummary();
    return this.pinnedOnTop;
  }

  getTraySummary(): TraySeatSummary {
    let seatCount = 0;
    let pendingHoldCount = 0;
    for (const s of this.seats.values()) {
      if (s.closed) continue;
      seatCount += 1;
      if (s.activeCommitTxId !== null) pendingHoldCount += 1;
      pendingHoldCount += s.commitCardQueue.length;
    }
    if (this.vmDisplay?.hasActiveHold) {
      pendingHoldCount += 1;
    }
    const hasLiveSurface = seatCount > 0 || (this.primaryHost !== null && !this.primaryHost.closed && this.activeSurface === 'macos');
    return {
      policyMode: this.policyConfig.mode ?? 'strict',
      seatCount,
      pendingHoldCount,
      displayMode: hasLiveSurface ? this.displayMode : 'hidden',
      glassPinnedOnTop: this.pinnedOnTop,
      mcpReady: this.mcpReady,
    };
  }

  private emitTraySummary(): void {
    if (!this.onTraySummaryChange) return;
    try {
      this.onTraySummaryChange(this.getTraySummary());
    } catch {}
  }

  private hasAnyActiveHoldSeat(): boolean {
    if (this.vmDisplay?.hasActiveHold) return true;
    for (const s of this.seats.values()) {
      if (!s.closed && (s.activeCommitTxId !== null || s.commitCardQueue.length > 0)) {
        return true;
      }
    }
    return false;
  }

  private parkGlassWindowInvisibly(host: GlassWindowHost): void {
    if (host.closed || host.window.isDestroyed()) return;
    // Invisible compositor parking (#100 #2): keeps Chromium Viz compositor + full viewport bounds
    // alive for Agent CDP/screenshots/Mini-HUD preview while 100% click-through and invisible (ZERO window.blur()).
    host.window.setFocusable(false);
    host.window.setIgnoreMouseEvents(true);
    host.window.setAlwaysOnTop(false);
    host.window.setOpacity(0);
  }

  private revealGlassWindowSync(host: GlassWindowHost): void {
    if (host.closed || host.window.isDestroyed()) return;
    host.setPinnedOnTop(this.pinnedOnTop);
    host.window.setIgnoreMouseEvents(false);
    host.window.setOpacity(1);
    host.window.showInactive();
  }

  private pauseActiveHumanSeatForParking(host: GlassWindowHost, reason: string): void {
    const activeId = host.coordinator.getActiveSeatId();
    if (!activeId) return;
    const snap = this.arbiter.getSnapshot(activeId);
    if (snap && (snap.state === 'Human' || snap.state === 'TakingOver')) {
      this.arbiter.pauseSeat(activeId, reason, 'human_takeover');
      const seat = this.seats.get(activeId);
      if (seat && !seat.closed) {
        this.applyNonInteractiveWindowState(seat);
        void seat.driver.setFocusEmulation(false).catch(() => {});
      }
    }
  }

  /**
   * Authoritative 3-state display mode switcher (`full` / `mini` / `hidden`, #100 #2).
   * - Never resizes `seatView`, never breaks active `Agent` leases, never calls `window.blur()`.
   * - Active Commit Card HOLD always forces `'full'`.
   */
  async setDisplayMode(requested: GlassDisplayMode): Promise<GlassDisplayMode> {
    const hasMacosSurface = Boolean(
      this.primaryHost &&
        !this.primaryHost.closed &&
        (this.activeSurface === 'macos' || this.isVmActiveRunning()),
    );
    const hasSeats = (this.seats.size > 0 || hasMacosSurface) && Boolean(this.primaryHost && !this.primaryHost.closed);
    const hasActiveHold = this.hasAnyActiveHoldSeat();
    const transition = computeDisplayModeTransition(this.displayMode, requested, {
      hasSeats,
      hasActiveHold,
    });

    const host = this.primaryHost;
    if (!hasSeats || !host || host.closed || host.window.isDestroyed()) {
      this.stopMiniPreviewLoop();
      this.miniHud?.hide();
      this.displayMode = 'hidden';
      this.emitDockViewportChange();
      this.emitTraySummary();
      return this.displayMode;
    }

    if (transition.shouldPauseHuman) {
      this.pauseActiveHumanSeatForParking(
        host,
        transition.to === 'mini' ? 'switched_to_mini' : 'window_hidden',
      );
    }

    if (transition.parkMainGlass) {
      this.parkGlassWindowInvisibly(host);
    } else if (transition.revealMainGlass) {
      this.stopMiniPreviewLoop();
      this.miniHud?.hide();
      this.revealGlassWindowSync(host);
    }

    this.displayMode = transition.to;

    const useNativeVmMini =
      transition.showMiniHud &&
      this.activeSurface === 'macos' &&
      this.isVmActiveRunning() &&
      Boolean(this.vmDisplay?.docked);

    if (useNativeVmMini) {
      // Docked macOS VM transitions to its own native 380x240 PiP HUD via emitDockViewportChange() (#154)
      this.stopMiniPreviewLoop();
      this.miniHud?.hide();
    } else if (transition.showMiniHud && this.seats.size > 0) {
      let mini: MiniHudHost | null = null;
      try {
        mini = await this.getOrCreateMiniHud();
      } catch (err) {
        console.error(
          '[batonpass:mini-hud] failed to initialize Mini-HUD; rolling back to full mode:',
          err instanceof Error ? err.message : err,
        );
        this.stopMiniPreviewLoop();
        if (this.displayMode === 'mini' && !host.closed && !host.window.isDestroyed()) {
          this.displayMode = 'full';
          this.revealGlassWindowSync(host);
          this.syncTabVisibility(host);
          this.pushGlassStateForHost(host);
        }
        this.emitDockViewportChange();
        this.emitTraySummary();
        return this.displayMode;
      }
      // Re-check in case Commit Card HOLD or mode switch occurred while MiniHudHost loaded
      if (this.displayMode === 'mini' && !mini.closed) {
        mini.show();
        const activeId = host.coordinator.getActiveSeatId();
        const activeSeat = activeId ? this.seats.get(activeId) : undefined;
        if (activeSeat && !activeSeat.closed) {
          this.pushMiniHudState(activeSeat);
        }
        this.startMiniPreviewLoop();
        void this.captureAndPushMiniPreview();
      } else {
        this.stopMiniPreviewLoop();
        mini.hide();
      }
    } else if (transition.showMiniHud && this.seats.size === 0) {
      // macOS surface with stopped VM & 0 Web seats -> park cleanly in hidden mode
      this.stopMiniPreviewLoop();
      this.miniHud?.hide();
      this.displayMode = 'hidden';
    } else if (transition.hideMiniHud) {
      this.stopMiniPreviewLoop();
      this.miniHud?.hide();
    }

    if (this.displayMode === 'full') {
      this.syncTabVisibility(host);
      this.pushGlassStateForHost(host);
    }

    if (transition.shouldPauseHuman) {
      void this.restoreHostFocusIfIdle();
    }
    this.emitDockViewportChange();
    this.emitTraySummary();
    return this.displayMode;
  }

  /** Reveals the existing glass window (`full`) on its last active surface, or opens a fresh blank tab if idle. */
  async revealOrOpenGlassWindow(): Promise<void> {
    if (
      this.primaryHost &&
      !this.primaryHost.closed &&
      !this.primaryHost.window.isDestroyed() &&
      (this.seats.size > 0 || this.activeSurface === 'macos' || this.isVmActiveRunning())
    ) {
      await this.setDisplayMode('full');
      return;
    }
    if (this.isVmActiveRunning()) {
      await this.activateMacosSurface({ revealWindow: true });
      return;
    }
    await this.openQuickTab();
  }

  /** Parks the glass window invisibly in background WITHOUT stopping Agent seats. */
  hideGlassWindow(): void {
    void this.setDisplayMode('hidden');
  }

  /** Opens a new isolated tab (blank or quick site) from the macOS Tray menu or app startup. */
  async openQuickTab(requestedUrl?: string): Promise<void> {
    const host = await this.getOrCreateGlassHost();
    if (this.seats.size > 0 && this.displayMode !== 'full') {
      await this.setDisplayMode('full');
    }
    await this.handleNewTabAction(host, requestedUrl);
    if (this.seats.size > 0 && this.displayMode !== 'full') {
      await this.setDisplayMode('full');
    }
    this.emitTraySummary();
  }

  private async handleMiniHudTakeover(): Promise<void> {
    const host = this.primaryHost;
    if (!host || host.closed) return;
    await this.setDisplayMode('full');
    const activeId = host.coordinator.getActiveSeatId();
    const activeSeat = activeId ? this.seats.get(activeId) : undefined;
    if (activeSeat && !activeSeat.closed) {
      await this.handleHumanTakeover(activeSeat, 'manual_button', null);
    }
  }

  private cycleActiveTabFromMiniHud(delta: -1 | 1): void {
    const host = this.primaryHost;
    if (!host || host.closed) return;
    const order = host.coordinator.getTabOrder();
    if (order.length <= 1) return;
    const curId = host.coordinator.getActiveSeatId();
    const curIdx = curId ? order.indexOf(curId) : 0;
    const nextIdx = (curIdx + delta + order.length) % order.length;
    const nextSeatId = order[nextIdx];
    if (nextSeatId) {
      this.switchActiveTab(host, nextSeatId);
      void this.captureAndPushMiniPreview();
    }
  }

  private async getOrCreateMiniHud(): Promise<MiniHudHost> {
    if (this.miniHud && !this.miniHud.closed && !this.miniHud.window.isDestroyed()) {
      return this.miniHud;
    }
    if (this.creatingMiniHudPromise) {
      return this.creatingMiniHudPromise;
    }
    this.creatingMiniHudPromise = MiniHudHost.create({
      initialPosition: this.savedMiniHudPosition,
      onPositionChanged: (pos) => {
        this.savedMiniHudPosition = pos;
      },
      onClosed: () => {
        this.stopMiniPreviewLoop();
        this.miniHud = null;
        if (this.displayMode === 'mini') {
          this.displayMode = 'hidden';
          this.emitTraySummary();
        }
      },
    })
      .then((mini) => {
        this.miniHud = mini;
        return mini;
      })
      .finally(() => {
        this.creatingMiniHudPromise = null;
      });
    return this.creatingMiniHudPromise;
  }

  private startMiniPreviewLoop(): void {
    if (this.miniPreviewTimer) return;
    this.miniPreviewTimer = setInterval(() => {
      void this.captureAndPushMiniPreview();
    }, 650);
    this.miniPreviewTimer.unref?.();
  }

  private stopMiniPreviewLoop(): void {
    if (this.miniPreviewTimer) {
      clearInterval(this.miniPreviewTimer);
      this.miniPreviewTimer = null;
    }
  }

  private async captureAndPushMiniPreview(): Promise<void> {
    if (this.displayMode !== 'mini' || this.miniPreviewInFlight) return;
    const mini = this.miniHud;
    const host = this.primaryHost;
    if (!mini || mini.closed || mini.window.isDestroyed() || !host || host.closed) return;
    const activeId = host.coordinator.getActiveSeatId();
    const seat = activeId ? this.seats.get(activeId) : undefined;
    if (!seat || seat.closed || seat.seatView.webContents.isDestroyed()) return;

    // Privacy boundary: NEVER capture preview frames during Human/TakingOver states
    const floor = this.arbiter.getSnapshot(seat.seatId);
    if (!floor || floor.state === 'Human' || floor.state === 'TakingOver') return;

    this.miniPreviewInFlight = true;
    try {
      const nativeImg = await seat.seatView.webContents.capturePage();
      // Discard late frame if mode/tab/state changed mid-capture
      if (
        this.displayMode !== 'mini' ||
        mini.closed ||
        mini.window.isDestroyed() ||
        seat.closed ||
        host.coordinator.getActiveSeatId() !== seat.seatId
      ) {
        return;
      }
      const postFloor = this.arbiter.getSnapshot(seat.seatId);
      if (!postFloor || postFloor.state === 'Human' || postFloor.state === 'TakingOver') return;

      const resized = nativeImg.resize({ width: MINI_HUD_PREVIEW_WIDTH, quality: 'good' });
      const sz = resized.getSize();
      if (sz.width <= 0 || sz.height <= 0) return;
      const jpegBase64 = resized.toJPEG(72).toString('base64');
      mini.window.webContents.send('batonpass:mini:preview', {
        seatId: seat.seatId,
        dataUrl: `data:image/jpeg;base64,${jpegBase64}`,
        width: sz.width,
        height: sz.height,
      });
    } catch {
      // Transient capture failure during navigation is safe to skip
    } finally {
      this.miniPreviewInFlight = false;
    }
  }

  private pushMiniHudState(seat: ManagedSeat): void {
    const mini = this.miniHud;
    if (this.displayMode !== 'mini' || !mini || mini.closed || mini.window.isDestroyed()) return;
    const host = seat.glassHost;
    const order = host.coordinator.getTabOrder();
    const activeId = host.coordinator.getActiveSeatId();
    const activeSeat = (activeId ? this.seats.get(activeId) : null) ?? (!seat.closed ? seat : null);
    if (!activeSeat || activeSeat.closed) return;
    const floor = this.arbiter.getSnapshot(activeSeat.seatId);
    if (!floor) return;

    const rawUrl = !activeSeat.seatView.webContents.isDestroyed()
      ? getWebContentsUrlSafe(activeSeat.seatView.webContents)
      : '';
    let hostLabel = '';
    try {
      if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
        hostLabel = new URL(rawUrl).hostname;
      }
    } catch {}

    mini.window.webContents.send('batonpass:mini:state', {
      seatId: activeSeat.seatId,
      title: activeSeat.title,
      hostLabel,
      state: floor.state,
      hasActiveHold: activeSeat.activeCommitTxId !== null,
      agentActionText: floor.state === 'Agent' ? activeSeat.agentActionText : null,
      tabIndex: Math.max(0, order.indexOf(activeSeat.seatId)),
      tabCount: order.length,
    });
  }

  // ---- BatonPassBackend (MCP tools) ----

  async seatList(principalId: string): Promise<{ seats: SeatSummary[] }> {
    const out: SeatSummary[] = [];
    for (const seat of this.seats.values()) {
      if (seat.closed || seat.principalId !== principalId) continue;
      const summary = this.toSeatSummary(seat);
      if (summary) out.push(summary);
    }
    return { seats: out };
  }

  async seatOpen(principalId: string, params: SeatOpenParams): Promise<SeatOpenResult> {
    return this.openSeatInternal(principalId, params, { userInitiated: false });
  }

  private async openSeatInternal(
    principalId: string,
    params: SeatOpenParams,
    opts: { userInitiated: boolean },
  ): Promise<SeatOpenResult> {
    if (!this.l4Host.isHealthy()) {
      throw new BatonPassIpcErrorResponse('L4 gate worker is down (fail-closed)', -32002, 'L4_UNAVAILABLE');
    }
    void this.captureHostFrontAppIfExternal();
    this.ensureFrontAppSampler();
    let activeCount = 0;
    for (const s of this.seats.values()) {
      if (!s.closed) activeCount += 1;
    }
    if (activeCount >= this.maxConcurrentSeats) {
      throw new BatonPassIpcErrorResponse(
        `Concurrent seat limit reached (${this.maxConcurrentSeats})`,
        -32003,
        'SEAT_LIMIT_REACHED',
      );
    }

    const seatId = `seat_${this.nextSeatSeq++}_${crypto.randomBytes(3).toString('hex')}`;
    const glassHost = await this.getOrCreateGlassHost();
    const explicitTitle = params.title?.trim();
    const initialTitle = explicitTitle || inferShortTitleFromUrl(params.url, '新标签页');

    let managed: ManagedSeat;
    try {
      managed = await createManagedSeat({
        seatId,
        principalId,
        title: initialTitle,
        autoTitle: !explicitTitle,
        initialUrl: params.url,
        glassHost,
        uaProfile: this.uaProfile,
        policyConfig: this.policyConfig,
        l4Host: this.l4Host,
        arbiter: this.arbiter,
        approvalManager: this.approvalManager,
        onSeatRegistered: (seat) => {
          this.seats.set(seat.seatId, seat);
          this.seatBySeatWcId.set(seat.seatView.webContents.id, seat);
          this.seatByMembraneWcId.set(seat.membraneView.webContents.id, seat);
          this.seatByCommitWcId.set(seat.commitCardView.webContents.id, seat);

          // Enforce Human sovereignty (#73 #1): external MCP `seat.open` MUST NOT interrupt
          // an active Human/TakingOver tab or cover an active Commit Card HOLD.
          const curActiveId = glassHost.coordinator.getActiveSeatId();
          const curActiveSeat = curActiveId ? this.seats.get(curActiveId) : undefined;
          const activeHasHold = Boolean(curActiveSeat && curActiveSeat.activeCommitTxId !== null);
          const shouldActivate = glassHost.coordinator.shouldActivateNewTab({
            userInitiated: opts.userInitiated,
            activeHasHold,
          });

          const sw = glassHost.coordinator.addTab(seat.seatId, shouldActivate);
          if (sw.pausedPreviousSeatId) {
            const prev = this.seats.get(sw.pausedPreviousSeatId);
            if (prev && !prev.closed) {
              void prev.driver.setFocusEmulation(false).catch(() => {});
              this.hideAgentCursor(prev);
            }
          }
          // Transition 0 -> 1 seats into 'full'; if already parked in 'mini'/'hidden' with existing seats, stay parked!
          if (this.seats.size === 1 && this.displayMode === 'hidden') {
            this.displayMode = 'full';
          }
          // Only adjust panel visibility when in 'full' mode on 'web' surface (never call window.blur() on NSPanel or disturb docked macOS z-order!)
          if (
            shouldActivate &&
            this.displayMode === 'full' &&
            this.activeSurface === 'web' &&
            !glassHost.window.isDestroyed()
          ) {
            glassHost.window.setFocusable(false);
            glassHost.window.showInactive();
          }
          this.syncTabVisibility(glassHost);
          this.pushGlassState(seat);
          if (this.displayMode === 'mini') {
            void this.captureAndPushMiniPreview();
          }
          this.emitTraySummary();
        },
        onSeatRollback: (failedSeatId) => {
          this.removeSeatFromMaps(failedSeatId);
          const rm = glassHost.coordinator.removeTab(failedSeatId);
          if (rm.shouldDestroyWindow) {
            if (this.isVmActiveRunning() || this.activeSurface === 'macos') {
              // Keep main Glass window alive when macOS surface or VM is active (#159 #1)
              this.activeSurface = 'macos';
              this.syncTabVisibility(glassHost);
              this.pushGlassStateForHost(glassHost);
              this.emitDockViewportChange();
            } else {
              this.destroyGlassHost(glassHost);
            }
          } else {
            this.syncTabVisibility(glassHost);
            const next = rm.nextActiveSeatId ? this.seats.get(rm.nextActiveSeatId) : undefined;
            if (next) this.pushGlassState(next);
          }
          this.emitTraySummary();
        },
        onSeatStatePush: (seat, navNotice) => this.pushGlassState(seat, navNotice),
        onMainFrameBlocked: (seat, info) => this.handleMainFrameBlocked(seat, info),
        onAgentCursor: (seat, ev) => this.pushAgentCursor(seat, ev),
        onCommitCardShow: (seat, tx, nonce) => this.showCommitCard(seat, tx, nonce),
        onSeatDebuggerDetached: (seat, reason) => {
          this.arbiter.pauseSeat(seat.seatId, `debugger_detached:${reason}`, 'internal_error');
          this.applyNonInteractiveWindowState(seat);
        },
      });
    } catch (err) {
      if (
        glassHost.coordinator.getTabCount() === 0 &&
        !this.isVmActiveRunning() &&
        this.activeSurface !== 'macos'
      ) {
        this.destroyGlassHost(glassHost);
      }
      throw err;
    }

    const summary = this.toSeatSummary(managed);
    if (!summary) {
      throw new Error(`Seat "${seatId}" disappeared during initialization`);
    }
    return { seat: summary };
  }

  async seatClose(principalId: string, params: SeatCloseParams): Promise<SeatCloseResult> {
    const seat = this.seats.get(params.seatId);
    if (!seat) {
      throw new BatonPassIpcErrorResponse(`Seat "${params.seatId}" not found`, -32004, 'SEAT_NOT_FOUND');
    }
    if (seat.principalId !== principalId) {
      throw new BatonPassIpcErrorResponse('Forbidden principal', -32003, 'FORBIDDEN_PRINCIPAL');
    }

    if (seat.closed) {
      return {
        closed: true,
        seatId: seat.seatId,
        cleanup: {
          storageCleared: true,
          cacheCleared: true,
          authCacheCleared: true,
          proxyRevoked: true,
          holdsCancelled: 0,
        },
      };
    }

    seat.closed = true;
    seat.driver.markDisposed();
    seat.commitCardQueue.length = 0;

    // 1. Revoke arbiter lease & cancel all active HOLDs immediately
    const holdsCancelled = this.approvalManager.cancelForSeat(seat.seatId, 'seat_closed');
    this.arbiter.unregisterSeat(seat.seatId);

    // 2. Revoke L4 proxy grant & destroy active sockets
    let proxyRevoked = false;
    try {
      await this.l4Host.revokeSeat(seat.seatId, seat.seatInstanceId);
      proxyRevoked = true;
    } catch {
      proxyRevoked = false;
    }

    // 3. Remove from lookup tables, detach child views from shared GlassWindowHost, and switch neighbor tab or close window
    const host = seat.glassHost;
    this.removeSeatFromMaps(seat.seatId);
    const rm = host.coordinator.removeTab(seat.seatId);

    try {
      if (!host.window.isDestroyed()) {
        try { host.window.contentView.removeChildView(seat.seatView); } catch {}
        try { host.window.contentView.removeChildView(seat.membraneView); } catch {}
        try { host.window.contentView.removeChildView(seat.commitCardView); } catch {}
      }
    } catch {}
    try {
      if (!seat.seatView.webContents.isDestroyed() && seat.seatView.webContents.debugger.isAttached()) {
        seat.seatView.webContents.debugger.detach();
      }
    } catch {}
    try { if (!seat.seatView.webContents.isDestroyed()) seat.seatView.webContents.close(); } catch {}
    try { if (!seat.membraneView.webContents.isDestroyed()) seat.membraneView.webContents.close(); } catch {}
    try { if (!seat.commitCardView.webContents.isDestroyed()) seat.commitCardView.webContents.close(); } catch {}

    if (rm.shouldDestroyWindow) {
      if (this.isVmActiveRunning() || this.activeSurface === 'macos') {
        // Keep main Glass window alive on the 🖥 macOS surface when a virtual macOS is running (#154)
        this.activeSurface = 'macos';
        if (!host.window.isDestroyed()) {
          this.syncMacosProcessTreeFocus(host);
        }
        this.syncTabVisibility(host);
        this.pushGlassStateForHost(host);
        this.emitDockViewportChange();
      } else {
        this.destroyGlassHost(host);
      }
    } else {
      if (rm.wasActive && !host.window.isDestroyed()) {
        host.window.setFocusable(false);
      }
      this.syncTabVisibility(host);
      const nextSeat = rm.nextActiveSeatId ? this.seats.get(rm.nextActiveSeatId) : undefined;
      if (nextSeat && !nextSeat.closed) {
        this.pushGlassState(nextSeat);
        if (this.displayMode === 'mini') {
          void this.captureAndPushMiniPreview();
        }
      }
    }

    // 4. Exhaustive session revocation (Codex Q6)
    let storageCleared = false;
    let cacheCleared = false;
    let authCacheCleared = false;
    try {
      await seat.ses.closeAllConnections();
    } catch {}
    try {
      await seat.ses.clearData();
      await seat.ses.clearStorageData();
      storageCleared = true;
    } catch {}
    try {
      await seat.ses.clearCache();
      await seat.ses.clearHostResolverCache();
      cacheCleared = true;
    } catch {}
    try {
      await seat.ses.clearAuthCache();
      authCacheCleared = true;
    } catch {}

    seat.pendingBodies.clear();
    seat.approvedRequestTx.clear();
    seat.baselineSnapshot = null;

    if (this.seats.size === 0) {
      this.stopFrontAppSampler();
    }
    void this.restoreHostFocusIfIdle();
    this.emitTraySummary();

    return {
      closed: true,
      seatId: seat.seatId,
      cleanup: {
        storageCleared,
        cacheCleared,
        authCacheCleared,
        proxyRevoked,
        holdsCancelled,
      },
    };
  }

  async observe(principalId: string, params: ObserveParams): Promise<ObserveResult> {
    const seat = this.requireOwnedSeat(principalId, params.seatId);
    try {
      return await seat.driver.observe(principalId, params.want);
    } catch (err) {
      if (err instanceof LeaseRevokedError) {
        throw new BatonPassIpcErrorResponse(
          err.message,
          -32010,
          err.check.code,
          {
            snapshot: err.check.snapshot,
            pendingDelta: err.check.pendingDelta ?? null,
          },
        );
      }
      throw err;
    }
  }

  async act(principalId: string, params: ActParams): Promise<ActResult> {
    const seat = this.seats.get(params.seatId);
    const lease = this.arbiter.checkActLease(
      params.seatId,
      principalId,
      params.epoch,
      params.seatInstanceId,
      params.docGen,
    );
    if (!lease.allowed || !seat || seat.closed) {
      const snap = lease.snapshot ?? this.arbiter.getSnapshot(params.seatId);
      return {
        ok: false,
        seatId: params.seatId,
        seatInstanceId: snap?.seatInstanceId,
        epoch: snap?.epoch ?? 0,
        docGen: snap?.docGen ?? 0,
        idempotencyKey: params.idempotencyKey,
        code: lease.code ?? 'SEAT_NOT_FOUND',
        message: lease.message ?? `Seat "${params.seatId}" unavailable`,
        snapshot: snap ?? undefined,
        pendingDelta: lease.pendingDelta ?? null,
      };
    }

    const idem = this.idempotency.reserveInFlight(
      principalId,
      params.seatId,
      params.idempotencyKey,
      params.action,
    );
    if (idem.kind === 'conflict' || idem.kind === 'in_flight') {
      const snap = this.arbiter.getSnapshot(params.seatId);
      return {
        ok: false,
        seatId: params.seatId,
        seatInstanceId: snap?.seatInstanceId,
        epoch: snap?.epoch ?? 0,
        docGen: snap?.docGen ?? 0,
        idempotencyKey: params.idempotencyKey,
        code: 'IDEMPOTENCY_CONFLICT',
        message: idem.message,
        snapshot: snap ?? undefined,
      };
    }
    if (idem.kind === 'replay') {
      return idem.result;
    }

    let recorded = false;
    const txIdxBefore = seat.recentTxIds.length;
    try {
      try {
        await seat.driver.executeAct(principalId, params.epoch, params.docGen, params.action);
      } catch (err) {
        if (err instanceof LeaseRevokedError) {
          const snap = err.check.snapshot ?? this.arbiter.getSnapshot(params.seatId);
          return {
            ok: false,
            seatId: params.seatId,
            seatInstanceId: snap?.seatInstanceId,
            epoch: snap?.epoch ?? 0,
            docGen: snap?.docGen ?? 0,
            idempotencyKey: params.idempotencyKey,
            code: err.check.code ?? 'FLOOR_PREEMPTED',
            message: err.message,
            snapshot: snap ?? undefined,
            pendingDelta: err.check.pendingDelta ?? null,
          };
        }
        const snap = this.arbiter.getSnapshot(params.seatId);
        const code = err instanceof ActionExecutionError ? err.code : 'INTERNAL_ERROR';
        return {
          ok: false,
          seatId: params.seatId,
          seatInstanceId: snap?.seatInstanceId,
          epoch: snap?.epoch ?? 0,
          docGen: snap?.docGen ?? 0,
          idempotencyKey: params.idempotencyKey,
          code,
          message: err instanceof Error ? err.message : String(err),
          snapshot: snap ?? undefined,
        };
      }

      // Wait briefly (25ms) so any click-triggered fetch enters webRequest HOLD and populates recentTxIds
      await new Promise((r) => setTimeout(r, 25));

      // Refresh baseline snapshot after Agent action ONLY if epoch/docGen/Agent state stayed identical across capture (Codex Q4 / #41 #2)
      const preCap = this.arbiter.getSnapshot(params.seatId);
      if (preCap && preCap.state === 'Agent' && !seat.closed) {
        try {
          const freshSnap = await seat.driver.captureFormSnapshot(preCap.docGen);
          const postCap = this.arbiter.getSnapshot(params.seatId);
          if (
            !seat.closed &&
            postCap &&
            postCap.state === 'Agent' &&
            postCap.epoch === preCap.epoch &&
            postCap.docGen === preCap.docGen
          ) {
            seat.baselineSnapshot = freshSnap;
          }
        } catch {
          // Keep previous baseline if capture failed transiently
        }
      }

      const afterSnap = this.arbiter.getSnapshot(params.seatId);
      const triggeredTxIds = seat.recentTxIds.slice(txIdxBefore);
      const result: ActResult = {
        ok: true,
        seatId: params.seatId,
        seatInstanceId: seat.seatInstanceId,
        epoch: afterSnap?.epoch ?? params.epoch,
        docGen: afterSnap?.docGen ?? params.docGen ?? 1,
        idempotencyKey: params.idempotencyKey,
        ...(triggeredTxIds.length > 0 ? { triggeredTxIds } : {}),
        snapshot: afterSnap ?? undefined,
      };
      this.idempotency.record(principalId, params.seatId, params.idempotencyKey, idem.payloadHash, result);
      recorded = true;
      this.pushGlassState(seat);
      return result;
    } finally {
      if (!recorded) {
        this.idempotency.abortInFlight(principalId, params.seatId, params.idempotencyKey, idem.payloadHash);
      }
    }
  }

  async floorStatus(principalId: string, params: FloorStatusParams): Promise<FloorStatusResult> {
    this.requireOwnedSeat(principalId, params.seatId);
    const floor = this.arbiter.getSnapshot(params.seatId);
    if (!floor) {
      throw new BatonPassIpcErrorResponse(`Seat "${params.seatId}" not found`, -32004, 'SEAT_NOT_FOUND');
    }
    return {
      floor,
      // Enforce Human privacy boundary even on floor.status (#41 #5)
      pendingDelta: floor.canAgentObserve ? this.arbiter.getPendingDelta(params.seatId) : null,
    };
  }

  async floorWait(principalId: string, params: FloorWaitParams): Promise<FloorWaitResult> {
    this.requireOwnedSeat(principalId, params.seatId);
    return this.arbiter.waitForChange(principalId, params);
  }

  async floorAckDelta(principalId: string, params: FloorAckDeltaParams): Promise<FloorAckDeltaResult> {
    const seat = this.requireOwnedSeat(principalId, params.seatId);
    const pendingBeforeAck = this.arbiter.getPendingDelta(params.seatId);
    const res = this.arbiter.ackDelta(
      params.seatId,
      principalId,
      params.deltaVersion,
      params.seatInstanceId,
    );
    if (res.ok && !seat.closed) {
      // Preserve a brief human-readable summary of what Agent just synced so the guidebar displays it
      const summary = formatHumanDeltaSummary(pendingBeforeAck);
      seat.lastAckedDeltaSummary = summary && summary !== '无表单改动' ? summary : null;
      // Transitioned Reconciling -> Agent: restore membrane, ensure non-focusable, re-enable focus emulation
      this.applyNonInteractiveWindowState(seat);
      await seat.driver.setFocusEmulation(true);
      this.pushGlassState(seat);
    }
    return res;
  }

  async outboxList(principalId: string, params: OutboxListParams): Promise<OutboxListResult> {
    if (params.seatId === 'vm_macos') {
      const vmTxs = this.vmBridge?.listVmOutbox ? this.vmBridge.listVmOutbox(principalId) : [];
      return { transactions: vmTxs };
    }
    if (params.seatId) {
      this.requireOwnedSeat(principalId, params.seatId);
    }
    const transactions = this.approvalManager.listTransactions({
      principalId,
      seatId: params.seatId,
    });
    if (!params.seatId && this.vmBridge?.listVmOutbox) {
      transactions.push(...this.vmBridge.listVmOutbox(principalId));
    }
    return { transactions };
  }

  async outboxGet(principalId: string, params: OutboxGetParams): Promise<OutboxGetResult> {
    const transaction =
      this.approvalManager.getTransaction(params.txId, principalId) ??
      (this.vmBridge?.getVmOutbox ? this.vmBridge.getVmOutbox(params.txId, principalId) : null);
    return { transaction };
  }

  // ---- Isolated macOS VM MCP delegation (strictly 5 formal tools via narrow VmAgentBridge, #181) ----

  private requireVmBridge(): VmAgentBridge {
    if (!this.vmBridge) {
      throw new BatonPassIpcErrorResponse(
        'Isolated macOS VM seat is not enabled in this mode',
        -32010,
        'VM_UNAVAILABLE',
      );
    }
    return this.vmBridge;
  }

  async vmStatus(principalId: string): Promise<VmAgentStatusResult> {
    return this.requireVmBridge().vmStatus(principalId);
  }

  async vmObserve(principalId: string, params: VmObserveParams): Promise<VmObserveResult> {
    return this.requireVmBridge().vmObserve(principalId, params);
  }

  async vmAct(principalId: string, params: VmActParams): Promise<VmActResult> {
    return this.requireVmBridge().vmAct(principalId, params);
  }

  async vmExec(principalId: string, params: VmExecParams): Promise<VmExecResult> {
    return this.requireVmBridge().vmExec(principalId, params);
  }

  async vmFloorAckDelta(
    principalId: string,
    params: VmFloorAckDeltaParams,
  ): Promise<VmFloorAckDeltaResult> {
    return this.requireVmBridge().vmFloorAckDelta(principalId, params);
  }

  // ---- Takeover / Handoff / Commit Card orchestration ----

  async handleHumanTakeover(
    seat: ManagedSeat,
    trigger: TakeoverTrigger,
    input: MembraneInputEvent | null,
  ): Promise<void> {
    if (seat.closed || this.displayMode !== 'full' || !seat.glassHost.coordinator.isIpcAllowedForSeat(seat.seatId)) {
      return;
    }

    // 1. Synchronously revoke Agent write + observation lease, increment epoch & globalFocusSeq,
    //    cancel pending HOLDs, and pause any other Human seat (A -> B).
    seat.lastAckedDeltaSummary = null;
    const begin = this.arbiter.beginTakeover(seat.seatId, trigger);

    // If another seat was paused (A -> B focus transfer), restore its membrane & remove focusability
    if (begin.pausedOtherSeatId) {
      const other = this.seats.get(begin.pausedOtherSeatId);
      if (other && !other.closed) {
        this.applyNonInteractiveWindowState(other);
        void other.driver.setFocusEmulation(false).catch(() => {});
        this.pushGlassState(other);
      }
    }

    // 2. Unmembrane, hide Agent cursor & focus panel (non-activating NSPanel keeps OS frontmost app unchanged)
    this.pushAgentCursor(seat, { visible: false });
    seat.membraneView.setVisible(false);
    if (!seat.window.isDestroyed()) {
      seat.window.setFocusable(true);
      seat.window.focus();
      seat.seatView.webContents.focus();
    }

    const isStillThisTakeover = (): boolean => {
      if (seat.closed) return false;
      const cur = this.arbiter.getSnapshot(seat.seatId);
      return (
        cur !== null &&
        cur.state === 'TakingOver' &&
        cur.epoch === begin.snapshot.epoch &&
        cur.globalFocusSeq === begin.focusSeq
      );
    };

    try {
      // 3. Sanitize any Agent-held buttons/keys in serialized CDP queue
      await seat.driver.sanitizeAfterPreemption();

      // 4. Replay intercepted first human gesture if triggered via membrane
      if (input) {
        const replayed = await seat.driver.replayHumanGesture(
          input,
          begin.snapshot.epoch,
          begin.focusSeq,
        );
        if (!replayed) {
          if (isStillThisTakeover()) {
            this.arbiter.failTakeover(
              seat.seatId,
              'stale_or_failed_gesture_replay',
              begin.snapshot.epoch,
              begin.focusSeq,
            );
            this.applyNonInteractiveWindowState(seat);
            void seat.driver.setFocusEmulation(false).catch(() => {});
          }
          return;
        }
      }

      // 5. Confirm TakingOver -> Human (verifies epoch & globalFocusSeq still match)
      const confirmed = this.arbiter.confirmTakeover(
        seat.seatId,
        begin.snapshot.epoch,
        begin.focusSeq,
      );
      if (!confirmed.ok) {
        // Only restore non-interactive state if NOT superseded by a newer active TakingOver/Human session
        if (confirmed.snapshot.state !== 'Human' && confirmed.snapshot.state !== 'TakingOver') {
          this.applyNonInteractiveWindowState(seat);
          void seat.driver.setFocusEmulation(false).catch(() => {});
        }
      }
    } catch (err) {
      if (isStillThisTakeover()) {
        this.arbiter.failTakeover(
          seat.seatId,
          err instanceof Error ? err.message : 'takeover_error',
          begin.snapshot.epoch,
          begin.focusSeq,
        );
        this.applyNonInteractiveWindowState(seat);
        void seat.driver.setFocusEmulation(false).catch(() => {});
      }
    }
  }

  async handleHumanHandoff(seat: ManagedSeat): Promise<void> {
    if (seat.closed || seat.handoffInFlight) return;
    const snap = this.arbiter.getSnapshot(seat.seatId);
    if (!snap || (snap.state !== 'Human' && snap.state !== 'Paused')) return;

    const startEpoch = snap.epoch;
    const startState = snap.state;
    const startDocGen = snap.docGen;
    seat.handoffInFlight = true;

    try {
      // 1. Restore membrane & return glass window to non-focusable state
      this.applyNonInteractiveWindowState(seat);
      void seat.driver.setFocusEmulation(false).catch(() => {});

      // 2. Capture sanitized post-human snapshot in isolated world & compute HumanDelta
      let deltaPayload;
      try {
        const afterSnap = await seat.driver.captureFormSnapshot(startDocGen);
        const cur = this.arbiter.getSnapshot(seat.seatId);
        // Abort if seat closed or a new takeover / state change occurred while capturing (#41 #2)
        if (seat.closed || !cur || cur.state !== startState || cur.epoch !== startEpoch) {
          return;
        }
        if (cur.docGen !== startDocGen) {
          // Page navigated mid-capture: do NOT overwrite baseline with mismatched docGen
          const prevUrl = seat.baselineSnapshot?.url;
          seat.baselineSnapshot = null;
          deltaPayload = {
            coverage: 'partial' as const,
            changed: [],
            deleted: [],
            added: [],
            urlBefore: prevUrl,
            urlAfter: getWebContentsUrlSafe(seat.seatView.webContents),
            urlChanged: true,
            redactedCount: afterSnap.redactedCount,
            note: 'navigation_during_handoff_capture',
            capturedAt: Date.now(),
          };
        } else {
          deltaPayload = diffFormSnapshots({
            before: seat.baselineSnapshot,
            after: afterSnap,
          });
          seat.baselineSnapshot = afterSnap;
        }
      } catch (err) {
        const cur = this.arbiter.getSnapshot(seat.seatId);
        if (seat.closed || !cur || cur.state !== startState || cur.epoch !== startEpoch) {
          return;
        }
        deltaPayload = {
          coverage: 'partial' as const,
          changed: [],
          deleted: [],
          added: [],
          urlBefore: seat.baselineSnapshot?.url,
          urlAfter: getWebContentsUrlSafe(seat.seatView.webContents),
          urlChanged: false,
          redactedCount: 0,
          note: `handoff_capture_error:${err instanceof Error ? err.message : String(err)}`,
          capturedAt: Date.now(),
        };
      }

      // 3. Transition Human/Paused -> Reconciling (locks deltaVersion; Agent MUST call ack_delta!)
      this.arbiter.handoffToReconciling(seat.seatId, deltaPayload);
      this.pushGlassState(seat);
      // 4. Return OS focus back to the user's prior foreground app (zero TCC) if no other seat is active
      void this.restoreHostFocusIfIdle();
    } finally {
      seat.handoffInFlight = false;
    }
  }

  async closeAllSeats(): Promise<void> {
    this.stopFrontAppSampler();
    this.stopMiniPreviewLoop();
    for (const seat of [...this.seats.values()]) {
      await this.seatClose(seat.principalId, { seatId: seat.seatId }).catch(() => {});
    }
    if (this.primaryHost) {
      this.destroyGlassHost(this.primaryHost);
    }
    if (this.miniHud) {
      this.miniHud.destroy();
      this.miniHud = null;
    }
    this.displayMode = 'hidden';
  }

  private async getOrCreateGlassHost(): Promise<GlassWindowHost> {
    if (this.primaryHost && !this.primaryHost.closed && !this.primaryHost.window.isDestroyed()) {
      return this.primaryHost;
    }
    if (this.creatingHostPromise) {
      return this.creatingHostPromise;
    }
    let winX = 440;
    let winY = 48;
    try {
      const wa = screen.getPrimaryDisplay().workArea;
      winX = Math.max(wa.x + 20, wa.x + wa.width - this.windowSize.width - 20);
      winY = Math.max(wa.y + 20, wa.y + Math.round((wa.height - this.windowSize.height) / 2));
    } catch {
      // Fallback to default coordinates
    }
    this.creatingHostPromise = GlassWindowHost.create({
      arbiter: this.arbiter,
      windowPosition: { x: winX, y: winY },
      windowSize: this.windowSize,
      resizable: true,
      alwaysOnTop: this.pinnedOnTop,
      onResize: (h, bounds) => {
        for (const id of h.coordinator.getTabOrder()) {
          const s = this.seats.get(id);
          if (!s || s.closed) continue;
          if (!boundsEqual(s.seatView.getBounds(), bounds)) s.seatView.setBounds(bounds);
          if (!boundsEqual(s.membraneView.getBounds(), bounds)) s.membraneView.setBounds(bounds);
          if (!boundsEqual(s.commitCardView.getBounds(), bounds)) s.commitCardView.setBounds(bounds);
        }
        this.emitDockViewportChange();
      },
      onMove: () => {
        this.emitDockViewportChange();
      },
      onShowOrFocus: () => {
        this.emitDockViewportChange({ forceOrderFront: true });
        this.scheduleUnpinnedDockRaise();
      },
      onWindowClosed: (h) => {
        this.unregisterGlassHost(h);
        void this.closeHostWindowSeats(h);
      },
    })
      .then((host) => {
        this.primaryHost = host;
        this.hostByGlassWcId.set(host.window.webContents.id, host);
        return host;
      })
      .finally(() => {
        this.creatingHostPromise = null;
      });
    return this.creatingHostPromise;
  }

  private unregisterGlassHost(host: GlassWindowHost): void {
    try {
      this.hostByGlassWcId.delete(host.window.webContents.id);
    } catch {}
    if (this.primaryHost === host) {
      this.primaryHost = null;
    }
  }

  private destroyGlassHost(host: GlassWindowHost): void {
    this.stopMiniPreviewLoop();
    this.miniHud?.hide();
    this.displayMode = 'hidden';
    this.unregisterGlassHost(host);
    host.destroy();
    this.emitDockViewportChange();
    this.emitTraySummary();
  }

  private async closeHostWindowSeats(host: GlassWindowHost): Promise<void> {
    const ids = host.coordinator.getTabOrder();
    for (const id of ids) {
      const s = this.seats.get(id);
      if (s && !s.closed) {
        await this.seatClose(s.principalId, { seatId: s.seatId }).catch(() => {});
      }
    }
    if (!host.closed && !host.window.isDestroyed()) {
      if (this.isVmActiveRunning()) {
        // Never kill an active virtual macOS when user clicks main glass ✕ — hide cleanly into background (#154)
        this.activeSurface = 'macos';
        await this.setDisplayMode('hidden');
      } else {
        this.destroyGlassHost(host);
      }
    }
  }

  private switchActiveTab(host: GlassWindowHost, targetSeatId: string): void {
    const sw = host.coordinator.switchActiveTab(targetSeatId);
    if (!sw.changed) return;
    if (sw.pausedPreviousSeatId) {
      const prev = this.seats.get(sw.pausedPreviousSeatId);
      if (prev && !prev.closed) {
        void prev.driver.setFocusEmulation(false).catch(() => {});
        this.hideAgentCursor(prev);
        if (!prev.seatView.webContents.isDestroyed()) {
          void prev.seatView.webContents
            .executeJavaScript('try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch {}')
            .catch(() => {});
        }
      }
      // Never call host.window.blur() on macOS NSPanel — it causes z-order flash (#83 #1)
      if (!host.window.isDestroyed()) {
        host.window.setFocusable(false);
      }
    }
    this.syncTabVisibility(host);
    const active = sw.activeSeatId ? this.seats.get(sw.activeSeatId) : undefined;
    if (active && !active.closed) {
      this.pushGlassState(active);
    }
  }

  private async handleNewTabAction(host: GlassWindowHost, requestedUrl?: string): Promise<void> {
    if (this.newTabInFlight) return;
    this.newTabInFlight = true;
    this.activeSurface = 'web';
    this.emitDockViewportChange();
    const activeId = host.coordinator.getActiveSeatId();
    const activeSeat = activeId ? this.seats.get(activeId) : undefined;
    const principalId = activeSeat?.principalId ?? 'agent-default';

    // If quote-demo single-origin mode and no explicit URL passed, open the quote URL directly;
    // in multi-site real-web mode, open a clean isolated blank tab in Human mode with quick-launch pills!
    const singleSiteId = this.policyConfig.sites[0]?.siteId;
    const isSingleQuote =
      !requestedUrl &&
      this.quickSites.length === 1 &&
      this.policyConfig.sites.length === 1 &&
      (singleSiteId === 'controlled-quote-demo' || singleSiteId === 'quote-demo');
    const initialUrl = requestedUrl ?? (isSingleQuote ? this.quickSites[0]?.url : undefined);

    try {
      const opened = await this.openSeatInternal(
        principalId,
        {
          ...(initialUrl ? { url: initialUrl } : {}),
        },
        { userInitiated: true },
      );
      if (!initialUrl) {
        const newSeat = this.seats.get(opened.seat.seatId);
        if (newSeat && !newSeat.closed) {
          await this.handleHumanTakeover(newSeat, 'manual_button', null);
          this.pushGlassState(newSeat, undefined, { focusAddressBar: true });
        }
      }
    } catch (err) {
      if (activeSeat && !activeSeat.closed) {
        this.pushGlassState(
          activeSeat,
          `新建标签失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      this.newTabInFlight = false;
    }
  }

  private syncTabVisibility(host: GlassWindowHost): void {
    if (host.closed || host.window.isDestroyed()) return;
    if (this.activeSurface === 'macos') {
      // Hide all Web child views cleanly so the docked macOS viewport (or inline empty-state card) owns 100% of the slot (#154)
      for (const seatId of host.coordinator.getTabOrder()) {
        const s = this.seats.get(seatId);
        if (!s || s.closed) continue;
        s.seatView.setVisible(false);
        s.membraneView.setVisible(false);
        s.commitCardView.setVisible(false);
      }
      return;
    }
    const bounds = host.getViewportBounds();
    const { showFirst, hideSecond } = host.coordinator.computeOrderedVisibilityTransitions((seatId) => {
      const s = this.seats.get(seatId);
      if (!s || s.closed) return null;
      const floor = this.arbiter.getSnapshot(seatId);
      return {
        state: floor?.state ?? null,
        hasActiveHold: s.activeCommitTxId !== null,
      };
    });

    // Phase 1: reveal active tab views FIRST (only call setBounds if bounds actually changed; no invalidate flash)
    for (const d of showFirst) {
      const s = this.seats.get(d.seatId);
      if (!s || s.closed) continue;
      if (d.seatViewVisible && !boundsEqual(s.seatView.getBounds(), bounds)) {
        s.seatView.setBounds(bounds);
      }
      if (d.membraneVisible && !boundsEqual(s.membraneView.getBounds(), bounds)) {
        s.membraneView.setBounds(bounds);
      }
      if (d.commitCardVisible && !boundsEqual(s.commitCardView.getBounds(), bounds)) {
        s.commitCardView.setBounds(bounds);
      }
      s.seatView.setVisible(d.seatViewVisible);
      s.membraneView.setVisible(d.membraneVisible);
      s.commitCardView.setVisible(d.commitCardVisible);
    }

    // Phase 2: hide inactive tabs SECOND to guarantee zero 1-frame transparent/white gap (#83 #1)
    for (const d of hideSecond) {
      const s = this.seats.get(d.seatId);
      if (!s || s.closed) continue;
      s.seatView.setVisible(d.seatViewVisible);
      s.membraneView.setVisible(d.membraneVisible);
      s.commitCardView.setVisible(d.commitCardVisible);
    }
  }

  private handleMainFrameBlocked(
    seat: ManagedSeat,
    info: { host: string; url: string; reason: string },
  ): void {
    if (seat.closed) return;
    const rawHost = info.host.split(':')[0] ?? info.host;
    seat.lastBlockedHost = rawHost;
    seat.lastBlockedUrl = info.url;
    const msg =
      this.policyConfig.mode === 'open-web'
        ? `⛔ 气闸拦截了 ${rawHost}（安全策略拒绝：${info.reason}）`
        : `⛔ 气闸拦截了 ${rawHost}（不在当前白名单）`;
    this.pushGlassState(seat, msg);
  }

  /**
   * Human-only temporary session domain allowlist (trusted `glass.html` button ONLY, NEVER MCP).
   * Validates strict public DNS hostname, updates per-seat PolicyEngine + L4 gate grant, and reloads.
   */
  private async handleAllowHostForSession(seat: ManagedSeat, requestedHost: string): Promise<void> {
    if (
      seat.closed ||
      this.policyConfig.mode === 'open-web' ||
      this.policyConfig.allowHumanBypassWriteGate !== true
    ) {
      return;
    }
    if (!seat.lastBlockedHost || requestedHost.trim().toLowerCase() !== seat.lastBlockedHost.trim().toLowerCase()) {
      return;
    }
    const cleanHost = isPublicHostnameForSessionAllow(requestedHost);
    if (!cleanHost) {
      this.pushGlassState(seat, `拒绝放行非公网/非法主机：${requestedHost.slice(0, 48)}`);
      return;
    }
    const grantRes = seat.policyEngine.allowHostForSession(cleanHost, { allowHumanWrites: true });
    if (!grantRes.ok) {
      this.pushGlassState(seat, `无法放行 ${cleanHost}：${grantRes.reason ?? 'rejected'}`);
      return;
    }
    try {
      await this.l4Host.grantSeat({
        seatId: seat.seatId,
        seatInstanceId: seat.seatInstanceId,
        proxyToken: seat.proxyToken,
        policyVersion: seat.policyEngine.policyVersion,
        allowedTargets: seat.policyEngine.deriveL4AllowTargets(),
        allowPublicInternet: false,
        deniedHosts: seat.policyEngine.deriveL4DeniedHosts(),
      });
    } catch (err) {
      this.pushGlassState(
        seat,
        `同步 L4 放行失败：${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    const targetUrl = seat.lastBlockedUrl;
    seat.lastBlockedHost = null;
    seat.lastBlockedUrl = null;
    this.pushGlassState(seat, `✅ 本会话已临时放行 ${cleanHost}（仅当前标签，Agent 写操作仍受拦截）`);

    if (!seat.seatView.webContents.isDestroyed()) {
      if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
        void seat.seatView.webContents.loadURL(targetUrl).catch(() => {});
      } else {
        seat.seatView.webContents.reload();
      }
    }
  }

  private removeSeatFromMaps(seatId: string): void {
    const seat = this.seats.get(seatId);
    if (!seat) return;
    this.seats.delete(seatId);
    try { this.seatBySeatWcId.delete(seat.seatView.webContents.id); } catch {}
    try { this.seatByMembraneWcId.delete(seat.membraneView.webContents.id); } catch {}
    try { this.seatByCommitWcId.delete(seat.commitCardView.webContents.id); } catch {}
  }

  private applyNonInteractiveWindowState(seat: ManagedSeat): void {
    if (seat.closed || seat.window.isDestroyed()) return;
    this.syncTabVisibility(seat.glassHost);
    if (seat.glassHost.coordinator.isIpcAllowedForSeat(seat.seatId)) {
      if (!seat.seatView.webContents.isDestroyed()) {
        void seat.seatView.webContents
          .executeJavaScript('try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch {}')
          .catch(() => {});
      }
      // Omit window.blur() on NSPanel to avoid panel z-order flash & 433ms handoff stall (#83 #1);
      // OS focus returns cleanly via restoreHostFocusIfIdle() using NSRunningApplication.activateWithOptions(2).
      seat.window.setFocusable(false);
    }
  }

  private showCommitCard(seat: ManagedSeat, tx: ApprovalTransaction, trustedUiNonce: string): void {
    if (seat.closed || seat.window.isDestroyed()) return;
    if (seat.activeCommitTxId !== null) {
      if (seat.activeCommitTxId !== tx.txId && !seat.commitCardQueue.some((item) => item.tx.txId === tx.txId)) {
        seat.commitCardQueue.push({ tx, trustedUiNonce });
        this.emitTraySummary();
      }
      return;
    }
    this.displayCommitCard(seat, tx, trustedUiNonce);
  }

  private displayCommitCard(seat: ManagedSeat, tx: ApprovalTransaction, trustedUiNonce: string): void {
    if (seat.closed || seat.window.isDestroyed()) return;
    // Snapshot external foreground app right before showing Commit Card (still non-activating)
    void this.captureHostFrontAppIfExternal();
    seat.activeCommitTxId = tx.txId;
    this.hideAgentCursor(seat);
    // Active Commit Card HOLD ALWAYS switches back to 'web' surface & expands to 'full' so approvals are never missed (#100 #2 / #154)
    if (this.activeSurface !== 'web') {
      this.activeSurface = 'web';
      this.emitDockViewportChange();
    }
    if (this.displayMode !== 'full') {
      this.stopMiniPreviewLoop();
      this.miniHud?.hide();
      this.revealGlassWindowSync(seat.glassHost);
      this.displayMode = 'full';
    }
    seat.commitCardView.webContents.send('batonpass:commit:tx', {
      transaction: tx,
      trustedUiNonce,
    });
    this.syncTabVisibility(seat.glassHost);
    this.pushGlassState(seat);
    this.emitTraySummary();
  }

  private advanceCommitCardQueue(seat: ManagedSeat): void {
    while (seat.commitCardQueue.length > 0) {
      const next = seat.commitCardQueue.shift()!;
      const live = this.approvalManager.getTransaction(next.tx.txId);
      if (live && live.status === 'held') {
        this.displayCommitCard(seat, live, next.trustedUiNonce);
        return;
      }
    }
    this.hideCommitCard(seat);
  }

  private hideCommitCard(seat: ManagedSeat): void {
    if (seat.closed || seat.window.isDestroyed()) return;
    seat.activeCommitTxId = null;
    seat.commitCardView.setVisible(false);
    seat.commitCardView.webContents.send('batonpass:commit:tx', null);
    this.syncTabVisibility(seat.glassHost);
    this.pushGlassState(seat);
    this.emitTraySummary();
  }

  private hideAgentCursor(seat: ManagedSeat): void {
    seat.agentActionText = null;
    if (seat.closed || seat.window.isDestroyed() || seat.membraneView.webContents.isDestroyed()) return;
    seat.membraneView.webContents.send('batonpass:membrane:cursor', { visible: false });
    if (
      this.displayMode === 'mini' &&
      this.miniHud &&
      !this.miniHud.closed &&
      !this.miniHud.window.isDestroyed() &&
      seat.glassHost.coordinator.getActiveSeatId() === seat.seatId
    ) {
      this.miniHud.window.webContents.send('batonpass:mini:cursor', { visible: false });
    }
  }

  private pushAgentCursor(seat: ManagedSeat, ev: AgentCursorEvent): void {
    if (ev.visible === false) {
      this.hideAgentCursor(seat);
      return;
    }
    if (seat.closed || seat.window.isDestroyed() || seat.membraneView.webContents.isDestroyed()) return;
    const floor = this.arbiter.getSnapshot(seat.seatId);
    if (!floor || floor.state !== 'Agent' || seat.activeCommitTxId !== null) return;
    seat.membraneView.webContents.send('batonpass:membrane:cursor', {
      visible: true,
      x: ev.x,
      y: ev.y,
      badge: ev.badge ?? 'Agent',
      pulse: Boolean(ev.pulse),
    });
    if (
      this.displayMode === 'mini' &&
      this.miniHud &&
      !this.miniHud.closed &&
      !this.miniHud.window.isDestroyed() &&
      seat.glassHost.coordinator.getActiveSeatId() === seat.seatId
    ) {
      const vp = seat.seatView.getBounds();
      const ratio = normalizeCursorRatio(ev.x, ev.y, vp);
      if (ratio) {
        this.miniHud.window.webContents.send('batonpass:mini:cursor', {
          visible: true,
          rx: ratio.rx,
          ry: ratio.ry,
          pulse: Boolean(ev.pulse),
        });
      }
    }
    if (ev.actionText && ev.actionText !== seat.agentActionText) {
      seat.agentActionText = ev.actionText;
      this.pushGlassState(seat);
    }
  }

  private pushGlassStateForHost(host: GlassWindowHost): void {
    if (host.closed || host.window.isDestroyed()) return;
    const activeId = host.coordinator.getActiveSeatId();
    const activeSeat = activeId ? this.seats.get(activeId) : undefined;
    if (activeSeat && !activeSeat.closed) {
      this.pushGlassState(activeSeat);
      return;
    }
    const policyMode = this.policyConfig.mode ?? 'strict';
    host.window.webContents.send('batonpass:glass:state', {
      seatId: '',
      state: 'Agent',
      epoch: 0,
      activeSeatId: '',
      activeSurface: this.activeSurface,
      policyMode,
      pinnedOnTop: this.pinnedOnTop,
      vmFolderChangedCount: this.vmFolderChangedCount,
      vm: this.vmDisplay,
      tabs: [],
      quickSites: this.quickSites,
      isBlankTab: true,
      title: 'BatonPass',
      url: '',
      hasActiveHold: false,
      blockedHost: null,
      deltaSummary: null,
      lastAckedDeltaSummary: null,
      agentActionText: null,
      canGoBack: false,
      canGoForward: false,
    });
  }

  private pushGlassState(
    seat: ManagedSeat,
    navNotice?: string,
    opts?: { focusAddressBar?: boolean },
  ): void {
    const host = seat.glassHost;
    if (host.closed || host.window.isDestroyed()) return;

    // Always render toolbar/guidebar from the currently ACTIVE tab while updating full tab strip statuses
    const activeId = host.coordinator.getActiveSeatId();
    const activeSeat = (activeId ? this.seats.get(activeId) : null) ?? (!seat.closed ? seat : null);
    if (!activeSeat || activeSeat.closed) return;

    const floor = this.arbiter.getSnapshot(activeSeat.seatId);
    if (!floor) return;
    if (floor.state !== 'Agent') {
      this.hideAgentCursor(activeSeat);
    }

    const tabs = host.coordinator.getTabOrder().map((id) => {
      const s = this.seats.get(id);
      const f = this.arbiter.getSnapshot(id);
      return {
        seatId: id,
        title: s?.title ?? id,
        state: f?.state ?? 'Agent',
        hasActiveHold: Boolean(s && s.activeCommitTxId !== null),
      };
    });

    const pendingDelta = floor.state === 'Reconciling' ? this.arbiter.getPendingDelta(activeSeat.seatId) : null;
    const seatAlive = !activeSeat.seatView.webContents.isDestroyed();
    const rawUrl = seatAlive ? activeSeat.seatView.webContents.getURL() : '';
    const isBlankTab = !rawUrl || rawUrl === 'about:blank' || rawUrl.startsWith('data:');
    const displayUrl = isBlankTab ? '' : getWebContentsUrlSafe(activeSeat.seatView.webContents);
    const canGoBack = seatAlive ? activeSeat.seatView.webContents.navigationHistory.canGoBack() : false;
    const canGoForward = seatAlive ? activeSeat.seatView.webContents.navigationHistory.canGoForward() : false;

    const policyMode = this.policyConfig.mode ?? 'strict';
    const blockedHost = activeSeat.lastBlockedHost
      ? {
          host: activeSeat.lastBlockedHost,
          url: activeSeat.lastBlockedUrl ? sanitizeUrl(activeSeat.lastBlockedUrl) : '',
          canAllowForSession:
            policyMode !== 'open-web' &&
            this.policyConfig.allowHumanBypassWriteGate === true &&
            isPublicHostnameForSessionAllow(activeSeat.lastBlockedHost) !== null,
        }
      : null;

    if (activeSeat.seatId === seat.seatId && opts?.focusAddressBar && floor.state === 'Human') {
      host.window.webContents.focus();
    }
    host.window.webContents.send('batonpass:glass:state', {
      ...floor,
      activeSeatId: activeSeat.seatId,
      activeSurface: this.activeSurface,
      policyMode,
      pinnedOnTop: this.pinnedOnTop,
      vmFolderChangedCount: this.vmFolderChangedCount,
      vm: this.vmDisplay,
      tabs,
      quickSites: this.quickSites,
      isBlankTab,
      title: activeSeat.title,
      url: displayUrl,
      hasActiveHold: activeSeat.activeCommitTxId !== null,
      blockedHost,
      deltaSummary: formatHumanDeltaSummary(pendingDelta),
      lastAckedDeltaSummary: floor.state === 'Agent' ? activeSeat.lastAckedDeltaSummary : null,
      agentActionText: floor.state === 'Agent' ? activeSeat.agentActionText : null,
      canGoBack,
      canGoForward,
      ...(activeSeat.seatId === seat.seatId && navNotice ? { navNotice } : {}),
      ...(activeSeat.seatId === seat.seatId && opts?.focusAddressBar ? { focusAddressBar: true } : {}),
    });
    if (this.displayMode === 'mini') {
      this.pushMiniHudState(activeSeat);
    }
  }

  private hasAnyActiveHumanOrHoldSeat(): boolean {
    if (this.vmDisplay?.humanTakeover) return true;
    if (this.vmDisplay?.hasActiveHold) return true;
    for (const s of this.seats.values()) {
      if (s.closed) continue;
      if (s.activeCommitTxId !== null) return true;
      const snap = this.arbiter.getSnapshot(s.seatId);
      if (snap && (snap.state === 'Human' || snap.state === 'TakingOver')) {
        return true;
      }
    }
    return false;
  }

  private ensureFrontAppSampler(): void {
    if (process.platform !== 'darwin' || this.frontSamplerTimer) return;
    this.frontSamplerTimer = setInterval(() => {
      if (this.seats.size === 0) {
        this.stopFrontAppSampler();
        return;
      }
      if (!this.hasAnyActiveHumanOrHoldSeat()) {
        void this.captureHostFrontAppIfExternal();
      }
    }, 1500);
    this.frontSamplerTimer.unref?.();
  }

  private stopFrontAppSampler(): void {
    if (this.frontSamplerTimer) {
      clearInterval(this.frontSamplerTimer);
      this.frontSamplerTimer = null;
    }
    if (this.unpinnedDockRaiseTimer) {
      clearTimeout(this.unpinnedDockRaiseTimer);
      this.unpinnedDockRaiseTimer = null;
    }
  }

  private isOwnHostProcessPid(pid: number): boolean {
    if (pid === process.pid) return true;
    const vmPid = this.vmDisplay?.vmHostPid;
    return typeof vmPid === 'number' && vmPid > 0 && pid === vmPid;
  }

  private async captureHostFrontAppIfExternal(): Promise<void> {
    if (process.platform !== 'darwin' || this.frontCaptureInFlight) return;
    if (this.hasAnyActiveHumanOrHoldSeat()) return;
    this.frontCaptureInFlight = true;
    try {
      const pid = await getFrontmostAppPidAsync();
      if (pid && !this.isOwnHostProcessPid(pid) && !this.hasAnyActiveHumanOrHoldSeat()) {
        this.lastHostFrontPid = pid;
      }
    } finally {
      this.frontCaptureInFlight = false;
    }
  }

  /** Returns OS foreground focus back to the user's prior external host app when idle (zero TCC). */
  async restoreHostFocusIfIdle(): Promise<void> {
    if (process.platform !== 'darwin') return;
    if (!this.lastHostFrontPid || this.isOwnHostProcessPid(this.lastHostFrontPid)) return;
    if (this.hasAnyActiveHumanOrHoldSeat()) return;
    const curFrontPid = await getFrontmostAppPidAsync();
    // Return focus when either Electron host OR batonpass-vmhost currently holds frontmost focus (#199)
    if (curFrontPid && this.isOwnHostProcessPid(curFrontPid) && !this.hasAnyActiveHumanOrHoldSeat()) {
      await activateAppByPidAsync(this.lastHostFrontPid);
    }
  }

  private toSeatSummary(seat: ManagedSeat): SeatSummary | null {
    const floor = this.arbiter.getSnapshot(seat.seatId);
    if (!floor) return null;
    return {
      seatId: seat.seatId,
      seatInstanceId: seat.seatInstanceId,
      principalId: seat.principalId,
      title: seat.title,
      url: getWebContentsUrlSafe(seat.seatView.webContents),
      policyVersion: seat.policyEngine.policyVersion,
      floor,
    };
  }

  private requireOwnedSeat(principalId: string, seatId: string): ManagedSeat {
    const seat = this.seats.get(seatId);
    if (!seat || seat.closed) {
      throw new BatonPassIpcErrorResponse(`Seat "${seatId}" not found`, -32004, 'SEAT_NOT_FOUND');
    }
    if (seat.principalId !== principalId) {
      throw new BatonPassIpcErrorResponse(
        `Principal "${principalId}" does not own seat "${seatId}"`,
        -32003,
        'FORBIDDEN_PRINCIPAL',
      );
    }
    return seat;
  }

  private parseMembraneInput(raw: unknown, seat: ManagedSeat): MembraneInputEvent | null {
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (o.kind !== 'pointerdown' && o.kind !== 'wheel') return null;
    if (typeof o.seq !== 'number' || !Number.isInteger(o.seq) || o.seq <= seat.lastMembraneSeq) {
      return null;
    }
    if (typeof o.x !== 'number' || typeof o.y !== 'number' || !Number.isFinite(o.x) || !Number.isFinite(o.y)) {
      return null;
    }
    const bounds = seat.membraneView.getBounds();
    if (o.x < 0 || o.y < 0 || o.x > bounds.width + 2 || o.y > bounds.height + 2) {
      return null;
    }
    seat.lastMembraneSeq = o.seq;
    return {
      kind: o.kind,
      seq: o.seq,
      x: Math.round(o.x),
      y: Math.round(o.y),
      button: o.button === 'right' || o.button === 'middle' ? o.button : 'left',
      clickCount: typeof o.clickCount === 'number' ? Math.max(1, Math.min(3, Math.round(o.clickCount))) : 1,
      deltaX: typeof o.deltaX === 'number' ? o.deltaX : 0,
      deltaY: typeof o.deltaY === 'number' ? o.deltaY : 0,
      modifiers: Array.isArray(o.modifiers)
        ? o.modifiers.filter((m): m is 'shift' | 'control' | 'alt' | 'meta' =>
            m === 'shift' || m === 'control' || m === 'alt' || m === 'meta',
          )
        : [],
    };
  }
}
