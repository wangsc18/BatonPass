import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, screen } from 'electron';
import { BATONPASS_UI_ORIGIN } from './protocol-scheme.js';
import {
  clampMiniHudPosition,
  computeDefaultMiniHudPosition,
  MINI_HUD_HEIGHT,
  MINI_HUD_WIDTH,
  type WindowPoint,
} from './window-mode.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`MiniHudHost timeout (${ms}ms) at: ${label}`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function preloadPath(filename: string): string {
  return path.join(__dirname, 'preload', filename);
}

export interface CreateMiniHudHostOptions {
  initialPosition?: WindowPoint | null;
  onPositionChanged?: (pos: WindowPoint) => void;
  onClosed?: () => void;
}

/**
 * Floating Tencent-Meeting-style non-activating Mini-HUD PiP panel (`344 x 248 px`).
 * - Always `focusable: false`, `alwaysOnTop: true` (`floating`), revealed strictly via `showInactive()`.
 * - Remembers user-dragged position clamped to the nearest display's visible `workArea`.
 * - Strictly isolated to `batonpass://ui/mini-hud.html` with zero approval actions.
 */
export class MiniHudHost {
  readonly window: BrowserWindow;
  closed = false;
  private savedPosition: WindowPoint | null;
  private readonly onPositionChanged?: (pos: WindowPoint) => void;

  private constructor(
    win: BrowserWindow,
    initialPosition: WindowPoint | null,
    onPositionChanged?: (pos: WindowPoint) => void,
  ) {
    this.window = win;
    this.savedPosition = initialPosition;
    this.onPositionChanged = onPositionChanged;
  }

  private static resolveDisplayPosition(saved: WindowPoint | null): WindowPoint {
    try {
      const size = { width: MINI_HUD_WIDTH, height: MINI_HUD_HEIGHT };
      if (saved) {
        const display = screen.getDisplayMatching({
          x: Math.round(saved.x),
          y: Math.round(saved.y),
          width: MINI_HUD_WIDTH,
          height: MINI_HUD_HEIGHT,
        });
        return clampMiniHudPosition(saved, display.workArea, size);
      }
      const primary = screen.getPrimaryDisplay();
      return computeDefaultMiniHudPosition(primary.workArea, size);
    } catch {
      return saved ?? { x: 960, y: 44 };
    }
  }

  static async create(opts: CreateMiniHudHostOptions = {}): Promise<MiniHudHost> {
    const startPos = MiniHudHost.resolveDisplayPosition(opts.initialPosition ?? null);
    const win = new BrowserWindow({
      type: 'panel',
      show: false,
      width: MINI_HUD_WIDTH,
      height: MINI_HUD_HEIGHT,
      x: startPos.x,
      y: startPos.y,
      frame: false,
      transparent: true,
      vibrancy: 'hud',
      visualEffectState: 'active',
      focusable: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: true,
      alwaysOnTop: true,
      webPreferences: {
        preload: preloadPath('mini-hud-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    win.webContents.on('preload-error', (_ev, p, err) => {
      console.error(`[batonpass:mini-hud] preload-error (${p}):`, err);
    });
    win.webContents.on('did-fail-load', (_ev, code, desc, url) => {
      console.error(`[batonpass:mini-hud] did-fail-load (${code} ${desc}) url=${url}`);
    });
    win.setAlwaysOnTop(true, 'floating');

    try {
      await withTimeout(win.loadURL(`${BATONPASS_UI_ORIGIN}/mini-hud.html`), 8000, 'load mini-hud.html');
    } catch (err) {
      if (!win.isDestroyed()) win.destroy();
      throw err;
    }

    const host = new MiniHudHost(win, startPos, opts.onPositionChanged);

    win.on('moved', () => {
      if (host.closed || win.isDestroyed()) return;
      try {
        const b = win.getBounds();
        const display = screen.getDisplayMatching(b);
        const clamped = clampMiniHudPosition({ x: b.x, y: b.y }, display.workArea, {
          width: MINI_HUD_WIDTH,
          height: MINI_HUD_HEIGHT,
        });
        host.savedPosition = clamped;
        host.onPositionChanged?.(clamped);
      } catch {}
    });

    win.on('closed', () => {
      if (!host.closed) {
        host.closed = true;
        opts.onClosed?.();
      }
    });

    return host;
  }

  show(): void {
    if (this.closed || this.window.isDestroyed()) return;
    const pos = MiniHudHost.resolveDisplayPosition(this.savedPosition);
    const cur = this.window.getBounds();
    if (cur.x !== pos.x || cur.y !== pos.y || cur.width !== MINI_HUD_WIDTH || cur.height !== MINI_HUD_HEIGHT) {
      this.window.setBounds({
        x: pos.x,
        y: pos.y,
        width: MINI_HUD_WIDTH,
        height: MINI_HUD_HEIGHT,
      });
    }
    this.window.setAlwaysOnTop(true, 'floating');
    this.window.showInactive();
  }

  hide(): void {
    if (this.closed || this.window.isDestroyed()) return;
    if (this.window.isVisible()) {
      this.window.hide();
    }
  }

  destroy(): void {
    this.closed = true;
    try {
      if (!this.window.isDestroyed()) this.window.destroy();
    } catch {}
  }
}
