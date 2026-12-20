import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from 'electron';
import type { ApprovalDecisionInput, ApprovalTransaction } from '@batonpass/protocol';
import type { ApprovalManager } from '@batonpass/core';
import { BATONPASS_UI_ORIGIN } from './protocol-scheme.js';
import { VM_MACOS_SEAT_ID } from './vm-agent-controller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface QueuedVmHold {
  tx: ApprovalTransaction;
  trustedUiNonce: string;
}

export interface VmCommitCardHostOptions {
  approvalManager: ApprovalManager;
  onRequestRestoreHostFocus?: () => void;
}

/**
 * Trusted floating `modal-panel` Commit Card window dedicated strictly to high-risk `vm.exec`
 * HOLD transactions (`seatId === 'vm_macos'`).
 *
 * Security invariants:
 * - Always renders at `modal-panel` level strictly above docked or floating `VZVirtualMachineView`.
 * - Reuses `batonpass://ui/commit-card.html` with sandboxed preload (`commit-card-preload.cjs`) and strict CSP.
 * - Verifies exact `sender.id`, `mainFrame`, `batonpass://ui/commit-card.html` URL, `activeTxId`, and `seatId === 'vm_macos'`.
 * - Closing the window manually rejects the active HOLD fail-closed.
 */
export class VmCommitCardHost {
  private readonly approvalManager: ApprovalManager;
  private readonly onRequestRestoreHostFocus?: () => void;
  private win: BrowserWindow | null = null;
  private ready = false;
  private queue: QueuedVmHold[] = [];
  private activeTxId: string | null = null;
  private activePayload: { transaction: ApprovalTransaction; trustedUiNonce: string } | null = null;
  private ipcListener: ((event: IpcMainEvent, raw: unknown) => void) | null = null;
  private destroyed = false;

  constructor(opts: VmCommitCardHostOptions) {
    this.approvalManager = opts.approvalManager;
    this.onRequestRestoreHostFocus = opts.onRequestRestoreHostFocus;
  }

  installIpcHandler(): void {
    if (this.ipcListener) return;
    this.ipcListener = (event: IpcMainEvent, raw: unknown) => {
      if (this.destroyed || !this.win || this.win.isDestroyed()) return;
      if (event.sender.id !== this.win.webContents.id) return;
      if (
        !event.senderFrame ||
        event.senderFrame !== this.win.webContents.mainFrame ||
        !event.senderFrame.url.startsWith(`${BATONPASS_UI_ORIGIN}/commit-card.html`)
      ) {
        return;
      }
      const input = raw as ApprovalDecisionInput | null;
      if (!input || typeof input.txId !== 'string' || this.activeTxId !== input.txId) {
        return;
      }
      const tx = this.approvalManager.getTransaction(input.txId);
      if (!tx || tx.seatId !== VM_MACOS_SEAT_ID) return;
      this.approvalManager.resolveDecision(input);
    };
    ipcMain.on('batonpass:commit:decision', this.ipcListener);
  }

  enqueueHold(tx: ApprovalTransaction, trustedUiNonce: string): void {
    if (this.destroyed || tx.seatId !== VM_MACOS_SEAT_ID) return;
    this.installIpcHandler();
    if (this.activeTxId === null) {
      this.showTransaction(tx, trustedUiNonce);
    } else {
      this.queue.push({ tx, trustedUiNonce });
    }
  }

  handleTransactionResolved(tx: ApprovalTransaction): void {
    if (tx.seatId !== VM_MACOS_SEAT_ID) return;
    this.queue = this.queue.filter((item) => item.tx.txId !== tx.txId);
    if (this.activeTxId === tx.txId) {
      this.advanceQueue();
    }
    const humanDecided =
      tx.status === 'approved' ||
      tx.status === 'rejected' ||
      (tx.status === 'cancelled' && tx.terminalReason === 'human_rejected');
    if (humanDecided && this.activeTxId === null) {
      this.onRequestRestoreHostFocus?.();
    }
  }

  clearAll(): void {
    this.queue.length = 0;
    this.activeTxId = null;
    this.activePayload = null;
    this.hideWindow();
  }

  destroy(): void {
    this.destroyed = true;
    this.clearAll();
    if (this.ipcListener) {
      ipcMain.removeListener('batonpass:commit:decision', this.ipcListener);
      this.ipcListener = null;
    }
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.destroy();
      } catch {}
    }
    this.win = null;
  }

  private advanceQueue(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      const cur = this.approvalManager.getTransaction(next.tx.txId);
      if (cur && cur.status === 'held') {
        this.showTransaction(cur, next.trustedUiNonce);
        return;
      }
    }
    this.activeTxId = null;
    this.activePayload = null;
    this.hideWindow();
  }

  private showTransaction(tx: ApprovalTransaction, trustedUiNonce: string): void {
    this.activeTxId = tx.txId;
    this.activePayload = { transaction: tx, trustedUiNonce };
    const win = this.ensureWindow();
    this.centerWindowOnActiveDisplay(win);
    win.setAlwaysOnTop(true, 'modal-panel');
    win.show();
    win.focus();
    win.moveTop();
    if (this.ready && !win.isDestroyed()) {
      try {
        win.webContents.send('batonpass:commit:tx', this.activePayload);
      } catch {}
    }
  }

  private hideWindow(): void {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      this.win.webContents.send('batonpass:commit:tx', null);
    } catch {}
    try {
      this.win.hide();
    } catch {}
  }

  private centerWindowOnActiveDisplay(win: BrowserWindow): void {
    try {
      const display =
        screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) ?? screen.getPrimaryDisplay();
      const wa = display.workArea;
      const [w = 560, h = 460] = win.getSize();
      const x = Math.round(wa.x + (wa.width - w) / 2);
      const y = Math.round(wa.y + (wa.height - h) / 2);
      win.setPosition(x, y, false);
    } catch {}
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) {
      return this.win;
    }
    this.ready = false;
    const preload = path.join(__dirname, 'preload', 'commit-card-preload.cjs');
    const win = new BrowserWindow({
      width: 560,
      height: 460,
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
      title: 'BatonPass · 虚拟 macOS 高危命令审批',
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
      if (!url.startsWith(`${BATONPASS_UI_ORIGIN}/commit-card.html`)) {
        ev.preventDefault();
      }
    });
    wc.on('will-redirect', (ev, url) => {
      if (!url.startsWith(`${BATONPASS_UI_ORIGIN}/commit-card.html`)) {
        ev.preventDefault();
      }
    });
    wc.on('did-finish-load', () => {
      this.ready = true;
      if (this.activePayload && !win.isDestroyed()) {
        try {
          win.webContents.send('batonpass:commit:tx', this.activePayload);
        } catch {}
      }
    });

    win.on('close', (ev) => {
      if (this.destroyed) return;
      ev.preventDefault();
      // Fail-closed: closing Commit Card rejects the active transaction
      const txId = this.activeTxId;
      if (txId) {
        this.approvalManager.cancel(txId, 'human_rejected');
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
    void win.loadURL(`${BATONPASS_UI_ORIGIN}/commit-card.html`).catch(() => {});
    return win;
  }
}
