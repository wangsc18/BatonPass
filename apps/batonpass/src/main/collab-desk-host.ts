/**
 * Wave 2 (#354): Human-Only Trusted Host Collaboration Desk Window (`CollabDeskHost`).
 *
 * Security invariants:
 * - Renders strictly from `batonpass://ui/collab-desk.html` with `sandbox: true`,
 *   `contextIsolation: true`, `nodeIntegration: false`, and `collab-desk-preload.cjs`.
 * - Rejects all external navigations, redirects, and popups.
 * - Verifies exact `event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame`
 *   and exact `batonpass://ui/collab-desk.html` URL on every `batonpass:collab:invoke` call.
 * - Strictly ZERO external Host MCP exposure.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  dialog,
  ipcMain,
  screen,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  COLLAB_DESK_UI_URL,
  isCollabDeskSenderAllowed,
  type CollabDeskStateSnapshot,
  type CollabLandingService,
} from './collab-landing-service.js';

export { isCollabDeskSenderAllowed };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COLLAB_DESK_URL = COLLAB_DESK_UI_URL;

export interface CollabDeskHostOptions {
  service: CollabLandingService;
}

export class CollabDeskHost {
  private readonly service: CollabLandingService;
  private win: BrowserWindow | null = null;
  private ipcInstalled = false;
  private destroyed = false;

  constructor(opts: CollabDeskHostOptions) {
    this.service = opts.service;
  }

  /** Helper for `CollabLandingService` `openPathFn` (opens private host copy in default macOS spreadsheet app). */
  async openHostFile(filePath: string): Promise<string> {
    return await shell.openPath(filePath);
  }

  /** Helper for `CollabLandingService` `pickFileFn` (native macOS `.xlsx` open dialog). */
  async pickWorkbookFile(opts?: { defaultPath?: string; title?: string }): Promise<string | null> {
    const dialogOpts: Electron.OpenDialogOptions = {
      title: opts?.title || '选择共享目录或试验工作簿（.xlsx）',
      ...(opts?.defaultPath ? { defaultPath: opts.defaultPath } : {}),
      properties: ['openFile'],
      filters: [{ name: 'Excel Workbook', extensions: ['xlsx'] }],
    };
    const res =
      this.win && !this.win.isDestroyed()
        ? await dialog.showOpenDialog(this.win, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts);
    if (res.canceled || res.filePaths.length === 0) {
      return null;
    }
    return path.resolve(res.filePaths[0]!);
  }

  pushState(state?: CollabDeskStateSnapshot): void {
    if (this.destroyed || !this.win || this.win.isDestroyed()) return;
    try {
      this.win.webContents.send('batonpass:collab:state', state ?? this.service.getState());
    } catch {}
  }

  private installIpcHandlers(): void {
    if (this.ipcInstalled) return;
    this.ipcInstalled = true;

    ipcMain.handle(
      'batonpass:collab:invoke',
      async (event: IpcMainInvokeEvent, raw: unknown): Promise<Record<string, unknown>> => {
        const win = this.win;
        const allowed = isCollabDeskSenderAllowed({
          senderId: event.sender?.id ?? null,
          windowWebContentsId: win && !win.isDestroyed() ? win.webContents.id : null,
          isMainFrame: Boolean(event.senderFrame && event.senderFrame === event.sender.mainFrame),
          frameUrl: event.senderFrame?.url ?? '',
        });
        if (!allowed) {
          return { ok: false, code: 'FORBIDDEN_SENDER', error: 'Unauthorized IPC sender' };
        }
        const payload =
          raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        return await this.service.handleInvoke(payload);
      },
    );
  }

  async openWindow(): Promise<void> {
    if (this.destroyed) return;
    this.installIpcHandlers();

    if (this.win && !this.win.isDestroyed()) {
      if (this.win.isMinimized()) this.win.restore();
      this.win.setAlwaysOnTop(true, 'modal-panel');
      this.win.show();
      this.win.focus();
      this.win.moveTop();
      this.pushState();
      return;
    }

    let winWidth = 1040;
    let winHeight = 760;
    let winX: number | undefined;
    let winY: number | undefined;
    try {
      const display =
        screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) ?? screen.getPrimaryDisplay();
      const wa = display.workArea;
      winWidth = Math.min(1080, Math.max(820, wa.width - 48));
      winHeight = Math.min(780, Math.max(580, wa.height - 48));
      winX = wa.x + Math.round((wa.width - winWidth) / 2);
      winY = wa.y + Math.round((wa.height - winHeight) / 2);
    } catch {}

    const preloadPath = path.join(__dirname, 'preload', 'collab-desk-preload.cjs');
    const win = new BrowserWindow({
      width: winWidth,
      height: winHeight,
      ...(winX !== undefined && winY !== undefined ? { x: winX, y: winY } : {}),
      minWidth: 820,
      minHeight: 580,
      title: 'BatonPass · 宿主协作台（M1 接手交还 · M2 局部带回 · M3 受控出口）',
      backgroundColor: '#0b1222',
      show: false,
      webPreferences: {
        preload: preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    this.win = win;
    win.setAlwaysOnTop(true, 'modal-panel');
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (ev, url) => {
      if (!url.startsWith(COLLAB_DESK_URL)) {
        ev.preventDefault();
      }
    });
    win.webContents.on('will-redirect', (ev, url) => {
      if (!url.startsWith(COLLAB_DESK_URL)) {
        ev.preventDefault();
      }
    });
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null;
      }
    });

    await win.loadURL(COLLAB_DESK_URL);
    if (!win.isDestroyed()) {
      win.setAlwaysOnTop(true, 'modal-panel');
      win.show();
      win.focus();
      win.moveTop();
      this.pushState();
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.ipcInstalled) {
      try {
        ipcMain.removeHandler('batonpass:collab:invoke');
      } catch {}
      this.ipcInstalled = false;
    }
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.destroy();
      } catch {}
    }
    this.win = null;
  }
}
