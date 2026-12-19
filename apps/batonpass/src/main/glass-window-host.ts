import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow } from 'electron';
import type { FloorArbiter } from '@batonpass/core';
import { BATONPASS_UI_ORIGIN } from './protocol-scheme.js';
import { boundsEqual, TabWindowCoordinator, type ViewportBounds } from './tab-coordinator.js';
import { computeVmDockScreenRect } from './vm-studio-state.js';

export { boundsEqual, type ViewportBounds };

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const GLASS_BORDER_PX = 4;
export const GLASS_TABBAR_HEIGHT = 34;
export const GLASS_TOOLBAR_HEIGHT = 36;
export const GLASS_TOPBAR_HEIGHT = GLASS_BORDER_PX + GLASS_TABBAR_HEIGHT + GLASS_TOOLBAR_HEIGHT; // 74px
export const GLASS_FOOTER_HEIGHT = 30;
export const DEFAULT_GLASS_WIDTH = 900;
export const DEFAULT_GLASS_HEIGHT = 760;
export const REAL_WEB_GLASS_WIDTH = 1040;
export const REAL_WEB_GLASS_HEIGHT = 780;

export interface CreateGlassWindowHostOptions {
  arbiter: FloorArbiter;
  windowPosition: { x: number; y: number };
  windowSize: { width: number; height: number };
  resizable?: boolean;
  alwaysOnTop?: boolean;
  onResize: (host: GlassWindowHost, bounds: ViewportBounds) => void;
  onMove?: (host: GlassWindowHost) => void;
  onShowOrFocus?: (host: GlassWindowHost) => void;
  onWindowClosed: (host: GlassWindowHost) => void;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`GlassWindowHost timeout (${ms}ms) at: ${label}`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function preloadPath(filename: string): string {
  return path.join(__dirname, 'preload', filename);
}

/**
 * Shared non-activating glass BrowserWindow hosting N isolated ManagedSeat tabs.
 * Each tab owns its own WebContentsView + membraneView + commitCardView + Session partition.
 */
export class GlassWindowHost {
  readonly window: BrowserWindow;
  readonly coordinator: TabWindowCoordinator;
  pinnedOnTop: boolean;
  closed = false;

  private constructor(win: BrowserWindow, arbiter: FloorArbiter, pinnedOnTop: boolean) {
    this.window = win;
    this.coordinator = new TabWindowCoordinator(arbiter);
    this.pinnedOnTop = pinnedOnTop;
  }

  static async create(opts: CreateGlassWindowHostOptions): Promise<GlassWindowHost> {
    const initialPinned = opts.alwaysOnTop ?? true;
    const win = new BrowserWindow({
      type: 'panel',
      show: false,
      width: opts.windowSize.width,
      height: opts.windowSize.height,
      minWidth: 720,
      minHeight: 540,
      resizable: opts.resizable ?? true,
      x: opts.windowPosition.x,
      y: opts.windowPosition.y,
      frame: false,
      transparent: true,
      vibrancy: 'hud',
      visualEffectState: 'active',
      focusable: false,
      hasShadow: false,
      alwaysOnTop: initialPinned,
      webPreferences: {
        preload: preloadPath('glass-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    win.webContents.on('preload-error', (_ev, p, err) => {
      console.error(`[batonpass:glass] preload-error (${p}):`, err);
    });
    win.webContents.on('did-fail-load', (_ev, code, desc, url) => {
      console.error(`[batonpass:glass] did-fail-load (${code} ${desc}) url=${url}`);
    });
    if (initialPinned) {
      win.setAlwaysOnTop(true, 'floating');
    } else {
      win.setAlwaysOnTop(false);
    }

    try {
      await withTimeout(win.loadURL(`${BATONPASS_UI_ORIGIN}/glass.html`), 8000, 'load glass.html');
    } catch (err) {
      if (!win.isDestroyed()) win.destroy();
      throw err;
    }

    // Show inactive (NEVER steals OS focus!)
    win.showInactive();

    const host = new GlassWindowHost(win, opts.arbiter, initialPinned);
    win.on('resize', () => {
      if (host.closed || win.isDestroyed()) return;
      opts.onResize(host, host.getViewportBounds());
    });
    win.on('move', () => {
      if (host.closed || win.isDestroyed()) return;
      opts.onMove?.(host);
    });
    win.on('show', () => {
      if (host.closed || win.isDestroyed()) return;
      opts.onShowOrFocus?.(host);
    });
    win.on('focus', () => {
      if (host.closed || win.isDestroyed()) return;
      opts.onShowOrFocus?.(host);
    });
    win.on('closed', () => {
      if (!host.closed) {
        host.closed = true;
        opts.onWindowClosed(host);
      }
    });
    return host;
  }

  setPinnedOnTop(pinned: boolean): void {
    this.pinnedOnTop = Boolean(pinned);
    if (this.closed || this.window.isDestroyed()) return;
    if (this.pinnedOnTop) {
      this.window.setAlwaysOnTop(true, 'floating');
    } else {
      this.window.setAlwaysOnTop(false);
    }
  }

  getViewportBounds(): ViewportBounds {
    if (this.window.isDestroyed()) {
      return { x: GLASS_BORDER_PX, y: GLASS_TOPBAR_HEIGHT, width: 800, height: 600 };
    }
    const [w, h] = this.window.getContentSize();
    const width = Math.max(100, (w ?? DEFAULT_GLASS_WIDTH) - GLASS_BORDER_PX * 2);
    const height = Math.max(
      100,
      (h ?? DEFAULT_GLASS_HEIGHT) - GLASS_TOPBAR_HEIGHT - GLASS_FOOTER_HEIGHT - GLASS_BORDER_PX,
    );
    return { x: GLASS_BORDER_PX, y: GLASS_TOPBAR_HEIGHT, width, height };
  }

  /** Computes the viewport's absolute Electron DIP screen rect for seamless docked macOS VM alignment (#154). */
  getViewportScreenBounds(): ViewportBounds | null {
    if (this.closed || this.window.isDestroyed()) return null;
    try {
      const cb = this.window.getContentBounds();
      return computeVmDockScreenRect(cb, {
        borderPx: GLASS_BORDER_PX,
        topbarPx: GLASS_TOPBAR_HEIGHT,
        footerPx: GLASS_FOOTER_HEIGHT,
      });
    } catch {
      return null;
    }
  }

  destroy(): void {
    this.closed = true;
    try {
      if (!this.window.isDestroyed()) this.window.destroy();
    } catch {}
  }
}
