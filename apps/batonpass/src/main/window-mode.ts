/**
 * Pure 3-state display mode state machine & Mini-HUD screen-geometry utilities (#100).
 * Zero Electron runtime imports so every transition and clamp rule is 100% unit-testable in Node.
 */

export type GlassDisplayMode = 'full' | 'mini' | 'hidden';

export const MINI_HUD_WIDTH = 344;
export const MINI_HUD_HEIGHT = 248;
export const MINI_HUD_MARGIN_PX = 18;
export const MINI_HUD_PREVIEW_WIDTH = 328;
export const MINI_HUD_PREVIEW_HEIGHT = 154;

export interface ScreenWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowPoint {
  x: number;
  y: number;
}

export interface DisplayModeTransition {
  from: GlassDisplayMode;
  to: GlassDisplayMode;
  changed: boolean;
  /** True when the full glass BrowserWindow must be invisibly parked (opacity=0, click-through, compositor alive). */
  parkMainGlass: boolean;
  /** True when the full glass BrowserWindow must be restored to visible floating state. */
  revealMainGlass: boolean;
  /** True when the Mini-HUD PiP panel must be shown (non-activating). */
  showMiniHud: boolean;
  /** True when the Mini-HUD PiP panel must be hidden. */
  hideMiniHud: boolean;
  /** True when any Human/TakingOver seat must be paused so an invisible window cannot trap input. */
  shouldPauseHuman: boolean;
}

/**
 * Computes default top-right Mini-HUD dock coordinates inside the display's `workArea`
 * with `marginPx` inset (default 18px).
 */
export function computeDefaultMiniHudPosition(
  workArea: ScreenWorkArea,
  size: { width: number; height: number } = { width: MINI_HUD_WIDTH, height: MINI_HUD_HEIGHT },
  marginPx = MINI_HUD_MARGIN_PX,
): WindowPoint {
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - size.width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - size.height);
  const rawX = Math.round(workArea.x + workArea.width - size.width - marginPx);
  const rawY = Math.round(workArea.y + marginPx);
  return {
    x: Math.min(maxX, Math.max(workArea.x, rawX)),
    y: Math.min(maxY, Math.max(workArea.y, rawY)),
  };
}

/**
 * Clamps a dragged Mini-HUD position so the entire panel stays within the visible `workArea`.
 * Falls back to default top-right position if coordinates are non-finite.
 */
export function clampMiniHudPosition(
  pos: WindowPoint,
  workArea: ScreenWorkArea,
  size: { width: number; height: number } = { width: MINI_HUD_WIDTH, height: MINI_HUD_HEIGHT },
): WindowPoint {
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
    return computeDefaultMiniHudPosition(workArea, size);
  }
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - size.width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - size.height);
  return {
    x: Math.round(Math.min(maxX, Math.max(workArea.x, pos.x))),
    y: Math.round(Math.min(maxY, Math.max(workArea.y, pos.y))),
  };
}

/**
 * Pure 3-state transition resolver (`full` <-> `mini` <-> `hidden`):
 * - With 0 seats: always resolves to `'hidden'`.
 * - With an active Commit Card HOLD: always forces `'full'` so human approval is never obscured or missed.
 * - Entering `'mini'` or `'hidden'` parks the main glass window invisibly (keeping Agent compositor &
 *   full-size viewport bounds alive) and pauses any active `Human`/`TakingOver` seat.
 */
export function computeDisplayModeTransition(
  current: GlassDisplayMode,
  requested: GlassDisplayMode,
  ctx: { hasSeats: boolean; hasActiveHold: boolean },
): DisplayModeTransition {
  let effectiveTarget: GlassDisplayMode = requested;
  if (!ctx.hasSeats) {
    effectiveTarget = 'hidden';
  } else if (ctx.hasActiveHold) {
    effectiveTarget = 'full';
  }

  const changed = current !== effectiveTarget;
  const parkMainGlass = ctx.hasSeats && (effectiveTarget === 'mini' || effectiveTarget === 'hidden');
  const revealMainGlass = ctx.hasSeats && effectiveTarget === 'full';
  const showMiniHud = ctx.hasSeats && effectiveTarget === 'mini';
  const hideMiniHud = !showMiniHud;
  const shouldPauseHuman = effectiveTarget === 'mini' || effectiveTarget === 'hidden';

  return {
    from: current,
    to: effectiveTarget,
    changed,
    parkMainGlass,
    revealMainGlass,
    showMiniHud,
    hideMiniHud,
    shouldPauseHuman,
  };
}

/**
 * Normalizes Agent viewport pointer `(x, y)` into `[0, 1]` ratios for rendering on Mini-HUD preview.
 */
export function normalizeCursorRatio(
  x: number,
  y: number,
  viewport: { width: number; height: number },
): { rx: number; ry: number } | null {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null;
  }
  const rx = Math.max(0, Math.min(1, x / viewport.width));
  const ry = Math.max(0, Math.min(1, y / viewport.height));
  return { rx, ry };
}
