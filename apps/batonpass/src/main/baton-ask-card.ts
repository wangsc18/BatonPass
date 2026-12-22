import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from 'electron';
import type {
  BatonAskRequest,
  BatonAskResponse,
  BatonContextAnchor,
} from '@batonpass/protocol';
import type { BatonAskManager } from '@batonpass/core';
import { BATONPASS_UI_ORIGIN } from './protocol-scheme.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASK_CARD_WIDTH = 420;
const ASK_CARD_EDGE_MARGIN = 18;

function timingSafeNonceEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeBatonAskCardHeight(ask: BatonAskRequest, hasContextDrift = false): number {
  let height = 228;
  if (hasContextDrift) {
    height += 54;
  }
  if (ask.detail) {
    height += Math.min(80, Math.ceil(ask.detail.length / 40) * 18 + 14);
  }
  if (ask.previews.length > 0) {
    height += 126;
  }
  if (ask.kind === 'choice') {
    height += Math.min(200, ask.options.length * 44);
    if (ask.allowCustomText) {
      height += 52;
    }
  }
  return Math.max(228, Math.min(580, height));
}

export interface BatonAskContextDriftInfo {
  originBranchId: string;
  originBranchLabel: string;
  currentBranchId: string;
  currentBranchLabel: string;
}

export interface BatonAskCardHostOptions {
  askManager: BatonAskManager;
  getCurrentContextAnchor?: () => BatonContextAnchor;
  getBranchLabel?: (branchId: string) => string | undefined;
  onAskAnswered?: (info: { ask: BatonAskRequest; response: BatonAskResponse }) => void;
  onRequestRestoreHostFocus?: () => void;
  onTakeoverFromAsk?: () => void;
}

export interface BatonAskCardPayload {
  ask: BatonAskRequest;
  queuedCount: number;
  contextDrift?: BatonAskContextDriftInfo | null;
}

/**
 * Non-intrusive trusted floating `modal-panel` Baton Ask Card docked at the top-right corner
 * of the active display (`workArea` + 18px margin).
 *
 * Security & focus invariants (Stage 6A #326 + Stage 6B P1-2 #332):
 * - Always opens with `win.showInactive()` + `modal-panel` level so an in-VM Agent calling
 *   `bp ask` / `bp need-human` NEVER steals keyboard focus from the user's foreground editor.
 * - Uses `batonpass://ui/baton-ask.html` with sandboxed preload (`baton-ask-preload.cjs`) and strict CSP.
 * - Verifies exact `sender.id`, `mainFrame`, `batonpass://ui/baton-ask.html` URL, `activeAskId`,
 *   and timing-safe `trustedUiNonce` on every decision IPC.
 * - Injects live `resolvedContext` on `resolveAsk` and surfaces an amber branch-drift banner if
 *   the active workspace branch changed since the ask was created (Codex P1-2).
 * - Closing the window manually resolves the active ask fail-closed as `'declined'`.
 */
export class BatonAskCardHost {
  private readonly askManager: BatonAskManager;
  private readonly getCurrentContextAnchor?: () => BatonContextAnchor;
  private readonly getBranchLabel?: (branchId: string) => string | undefined;
  private readonly onAskAnswered?: (info: { ask: BatonAskRequest; response: BatonAskResponse }) => void;
  private readonly onRequestRestoreHostFocus?: () => void;
  private readonly onTakeoverFromAsk?: () => void;
  private win: BrowserWindow | null = null;
  private ready = false;
  private activeAskId: string | null = null;
  private activePayload: BatonAskCardPayload | null = null;
  private decisionListener: ((event: IpcMainEvent, raw: unknown) => void) | null = null;
  private readyListener: ((event: IpcMainEvent) => void) | null = null;
  private destroyed = false;

  constructor(opts: BatonAskCardHostOptions) {
    this.askManager = opts.askManager;
    this.getCurrentContextAnchor = opts.getCurrentContextAnchor;
    this.getBranchLabel = opts.getBranchLabel;
    this.onAskAnswered = opts.onAskAnswered;
    this.onRequestRestoreHostFocus = opts.onRequestRestoreHostFocus;
    this.onTakeoverFromAsk = opts.onTakeoverFromAsk;
  }

  private computeContextDrift(ask: BatonAskRequest): BatonAskContextDriftInfo | null {
    if (!ask.originContext || !this.getCurrentContextAnchor) return null;
    const current = this.getCurrentContextAnchor();
    if (!current || current.branchId === ask.originContext.branchId) return null;
    return {
      originBranchId: ask.originContext.branchId,
      originBranchLabel:
        this.getBranchLabel?.(ask.originContext.branchId) || ask.originContext.branchId,
      currentBranchId: current.branchId,
      currentBranchLabel: this.getBranchLabel?.(current.branchId) || current.branchId,
    };
  }

  private isTrustedSender(event: IpcMainEvent): boolean {
    if (this.destroyed || !this.win || this.win.isDestroyed()) return false;
    if (event.sender.id !== this.win.webContents.id) return false;
    return Boolean(
      event.senderFrame &&
        event.senderFrame === this.win.webContents.mainFrame &&
        event.senderFrame.url.startsWith(`${BATONPASS_UI_ORIGIN}/baton-ask.html`),
    );
  }

  installIpcHandler(): void {
    if (this.decisionListener) return;
    this.decisionListener = (event: IpcMainEvent, raw: unknown) => {
      if (!this.isTrustedSender(event)) return;
      const input = raw as {
        askId?: unknown;
        trustedUiNonce?: unknown;
        status?: unknown;
        selectedOptionId?: unknown;
        customText?: unknown;
      } | null;
      if (
        !input ||
        typeof input.askId !== 'string' ||
        typeof input.trustedUiNonce !== 'string' ||
        (input.status !== 'answered' && input.status !== 'takeover' && input.status !== 'declined')
      ) {
        return;
      }

      const active = this.askManager.getActiveAsk();
      if (
        !active ||
        active.askId !== input.askId ||
        this.activeAskId !== input.askId ||
        !active.trustedUiNonce
      ) {
        return;
      }
      if (!timingSafeNonceEqual(input.trustedUiNonce, active.trustedUiNonce)) {
        return;
      }

      const resolvedContext = this.getCurrentContextAnchor?.();
      let response: BatonAskResponse;
      try {
        response = this.askManager.resolveAsk(active.askId, {
          trustedUiNonce: input.trustedUiNonce,
          status: input.status,
          ...(typeof input.selectedOptionId === 'string' && input.selectedOptionId
            ? { selectedOptionId: input.selectedOptionId }
            : {}),
          ...(typeof input.customText === 'string' && input.customText.trim()
            ? { customText: input.customText }
            : {}),
          ...(resolvedContext ? { resolvedContext } : {}),
        });
      } catch {
        return;
      }

      if (input.status === 'answered') {
        try {
          this.onAskAnswered?.({ ask: active, response });
        } catch {}
      }

      if (input.status === 'takeover') {
        this.onTakeoverFromAsk?.();
      } else if (!this.askManager.getActiveAsk()) {
        this.onRequestRestoreHostFocus?.();
      }
    };

    this.readyListener = (event: IpcMainEvent) => {
      if (!this.isTrustedSender(event)) return;
      this.ready = true;
      this.pushPayloadToWindow();
    };

    ipcMain.on('batonpass:ask:decision', this.decisionListener);
    ipcMain.on('batonpass:ask:ready', this.readyListener);
  }

  /** Synchronizes the floating Ask Card window with `BatonAskManager`'s current active & queued state. */
  syncFromManager(): void {
    if (this.destroyed) return;
    const active = this.askManager.getActiveAsk();
    const summary = this.askManager.getPendingSummary();
    if (!active) {
      this.activeAskId = null;
      this.activePayload = null;
      this.hideWindow();
      return;
    }

    this.installIpcHandler();
    const isNewCard = this.activeAskId !== active.askId;
    const contextDrift = this.computeContextDrift(active);
    this.activeAskId = active.askId;
    this.activePayload = {
      ask: active,
      queuedCount: summary.queuedCount,
      contextDrift,
    };

    const win = this.ensureWindow();
    const desiredHeight = computeBatonAskCardHeight(active, Boolean(contextDrift));
    try {
      const [curW, curH] = win.getSize();
      if (curW !== ASK_CARD_WIDTH || curH !== desiredHeight) {
        win.setSize(ASK_CARD_WIDTH, desiredHeight, false);
      }
    } catch {}
    if (isNewCard || !win.isVisible()) {
      this.positionTopRightOnActiveDisplay(win);
    }
    win.setAlwaysOnTop(true, 'modal-panel');
    // Strictly non-intrusive: NEVER steal foreground keyboard focus when Agent asks!
    if (!win.isVisible()) {
      win.showInactive();
    }
    this.pushPayloadToWindow();
  }

  /** Explicitly brings forward & focuses the active Ask Card ONLY when clicked by the human in Glass. */
  focusActiveAsk(): void {
    if (this.destroyed || !this.activeAskId) return;
    this.syncFromManager();
    if (!this.win || this.win.isDestroyed()) return;
    this.positionTopRightOnActiveDisplay(this.win);
    this.win.setAlwaysOnTop(true, 'modal-panel');
    this.win.show();
    this.win.focus();
    this.win.moveTop();
  }

  clearAll(): void {
    this.activeAskId = null;
    this.activePayload = null;
    this.hideWindow();
  }

  destroy(): void {
    this.destroyed = true;
    this.clearAll();
    if (this.decisionListener) {
      ipcMain.removeListener('batonpass:ask:decision', this.decisionListener);
      this.decisionListener = null;
    }
    if (this.readyListener) {
      ipcMain.removeListener('batonpass:ask:ready', this.readyListener);
      this.readyListener = null;
    }
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.destroy();
      } catch {}
    }
    this.win = null;
  }

  private pushPayloadToWindow(): void {
    if (!this.ready || !this.win || this.win.isDestroyed()) return;
    try {
      this.win.webContents.send('batonpass:ask:state', this.activePayload);
    } catch {}
  }

  private hideWindow(): void {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      this.win.webContents.send('batonpass:ask:state', null);
    } catch {}
    try {
      this.win.hide();
    } catch {}
  }

  private positionTopRightOnActiveDisplay(win: BrowserWindow): void {
    try {
      const display =
        screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) ?? screen.getPrimaryDisplay();
      const wa = display.workArea;
      const [w = ASK_CARD_WIDTH] = win.getSize();
      const x = Math.round(wa.x + wa.width - w - ASK_CARD_EDGE_MARGIN);
      const y = Math.round(wa.y + ASK_CARD_EDGE_MARGIN);
      win.setPosition(x, y, false);
    } catch {}
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) {
      return this.win;
    }
    this.ready = false;
    const preload = path.join(__dirname, 'preload', 'baton-ask-preload.cjs');
    const win = new BrowserWindow({
      width: ASK_CARD_WIDTH,
      height: 360,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: true,
      title: 'BatonPass · Agent 请求协作',
      webPreferences: {
        preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
      },
    });
    win.setAlwaysOnTop(true, 'modal-panel');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (ev, url) => {
      if (!url.startsWith(`${BATONPASS_UI_ORIGIN}/baton-ask.html`)) {
        ev.preventDefault();
      }
    });
    wc.on('will-redirect', (ev, url) => {
      if (!url.startsWith(`${BATONPASS_UI_ORIGIN}/baton-ask.html`)) {
        ev.preventDefault();
      }
    });
    wc.on('did-finish-load', () => {
      this.ready = true;
      this.pushPayloadToWindow();
    });

    win.on('close', (ev) => {
      if (this.destroyed) return;
      ev.preventDefault();
      const active = this.askManager.getActiveAsk();
      if (active && active.trustedUiNonce) {
        try {
          const resolvedContext = this.getCurrentContextAnchor?.();
          this.askManager.resolveAsk(active.askId, {
            trustedUiNonce: active.trustedUiNonce,
            status: 'declined',
            ...(resolvedContext ? { resolvedContext } : {}),
          });
        } catch {}
      } else {
        this.hideWindow();
      }
    });
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null;
        this.ready = false;
      }
    });

    this.win = win;
    void win.loadURL(`${BATONPASS_UI_ORIGIN}/baton-ask.html`).catch(() => {});
    return win;
  }
}
