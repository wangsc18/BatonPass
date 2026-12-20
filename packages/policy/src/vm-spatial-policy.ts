/**
 * Pure, deterministic Visual Geofence evaluator for isolated macOS VM pointer actions (#225 Wave 2).
 *
 * Security invariants:
 * - Evaluated in the host main process strictly BEFORE `AF_VSOCK` dispatch (vision models cannot bypass).
 * - Red (`deny`) fences ALWAYS take precedence over green (`allow`) fences.
 * - If one or more green (`allow`) fences exist, target coordinates (and drag endpoints) MUST fall inside
 *   at least one green fence.
 * - `drag` trajectories are checked with exact Liang-Barsky segment-rectangle intersection so an Agent
 *   cannot drag across a red (`deny`) fence even when both endpoints lie outside it.
 * - Fail-closed on non-finite / out-of-viewport coordinates or invalid `displaySize` whenever any fence is active.
 */

import type {
  VmActAction,
  VmDisplaySize,
  VmNormalizedRect,
  VmSpatialFence,
  VmSpatialGeofenceDecision,
} from '@batonpass/protocol';

const BOUNDARY_EPS = 1e-9;
const PARALLEL_EPS = 1e-12;

function isValidRect(rect: VmNormalizedRect | undefined): rect is VmNormalizedRect {
  if (!rect || typeof rect !== 'object') return false;
  const { nx, ny, nw, nh } = rect;
  if (
    !Number.isFinite(nx) ||
    !Number.isFinite(ny) ||
    !Number.isFinite(nw) ||
    !Number.isFinite(nh)
  ) {
    return false;
  }
  return (
    nx >= -BOUNDARY_EPS &&
    ny >= -BOUNDARY_EPS &&
    nw > 0 &&
    nh > 0 &&
    nx + nw <= 1 + 1e-4 &&
    ny + nh <= 1 + 1e-4
  );
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function rectBounds(rect: VmNormalizedRect): { xMin: number; yMin: number; xMax: number; yMax: number } {
  const xMin = clamp01(rect.nx);
  const yMin = clamp01(rect.ny);
  const xMax = clamp01(rect.nx + rect.nw);
  const yMax = clamp01(rect.ny + rect.nh);
  return { xMin, yMin, xMax, yMax };
}

/** Inclusive normalized point-in-rectangle check with floating-point tolerance. */
export function pointInNormalizedRect(nx: number, ny: number, rect: VmNormalizedRect): boolean {
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !isValidRect(rect)) {
    return false;
  }
  const { xMin, yMin, xMax, yMax } = rectBounds(rect);
  return (
    nx >= xMin - BOUNDARY_EPS &&
    nx <= xMax + BOUNDARY_EPS &&
    ny >= yMin - BOUNDARY_EPS &&
    ny <= yMax + BOUNDARY_EPS
  );
}

/**
 * Liang-Barsky parametric segment-rectangle intersection in normalized `[0, 1]` coordinates.
 * Returns `{ hit: true, tEnter, tExit }` with `0 <= tEnter <= tExit <= 1` when the closed segment
 * from `(x0, y0)` to `(x1, y1)` touches or crosses `rect`, or `{ hit: false }` otherwise.
 */
export function intersectSegmentWithNormalizedRect(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rect: VmNormalizedRect,
): { hit: true; tEnter: number; tExit: number } | { hit: false } {
  if (
    !Number.isFinite(x0) ||
    !Number.isFinite(y0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    !isValidRect(rect)
  ) {
    return { hit: false };
  }
  const { xMin, yMin, xMax, yMax } = rectBounds(rect);
  const dx = x1 - x0;
  const dy = y1 - y0;

  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [x0 - xMin, xMax - x0, y0 - yMin, yMax - y0];

  for (let i = 0; i < 4; i += 1) {
    const pi = p[i]!;
    const qi = q[i]!;
    if (Math.abs(pi) <= PARALLEL_EPS) {
      if (qi < -BOUNDARY_EPS) {
        return { hit: false };
      }
    } else {
      const r = qi / pi;
      if (pi < 0) {
        if (r > t1 + BOUNDARY_EPS) return { hit: false };
        if (r > t0) t0 = r;
      } else {
        if (r < t0 - BOUNDARY_EPS) return { hit: false };
        if (r < t1) t1 = r;
      }
    }
  }

  if (t0 > t1 + BOUNDARY_EPS) {
    return { hit: false };
  }
  const tEnter = Math.max(0, Math.min(1, t0));
  const tExit = Math.max(tEnter, Math.min(1, t1));
  return { hit: true, tEnter, tExit };
}

function isValidDisplaySize(displaySize: VmDisplaySize | undefined): displaySize is VmDisplaySize {
  return Boolean(
    displaySize &&
      Number.isFinite(displaySize.width) &&
      Number.isFinite(displaySize.height) &&
      displaySize.width > 0 &&
      displaySize.height > 0,
  );
}

function normalizeDisplayPoint(
  x: number,
  y: number,
  displaySize: VmDisplaySize,
): { ok: true; nx: number; ny: number } | { ok: false; reason: string } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, reason: 'Action coordinates must be finite numbers when spatial fences are active' };
  }
  if (x < 0 || y < 0 || x > displaySize.width || y > displaySize.height) {
    return {
      ok: false,
      reason: `Action coordinate (${x}, ${y}) lies outside VM display bounds (${displaySize.width}x${displaySize.height})`,
    };
  }
  return {
    ok: true,
    nx: x / displaySize.width,
    ny: y / displaySize.height,
  };
}

function formatFenceTag(fence: VmSpatialFence): string {
  const kindLabel = fence.kind === 'deny' ? '红区禁触围栏' : '绿区允许围栏';
  return fence.label ? `${kindLabel}「${fence.label}」` : `${kindLabel}(${fence.id})`;
}

/**
 * Evaluates whether a `vm.act` action is permitted by the active host-drawn spatial geofences.
 */
export function evaluateVmSpatialGeofence(
  action: VmActAction,
  fences: readonly VmSpatialFence[],
  displaySize: VmDisplaySize | undefined,
): VmSpatialGeofenceDecision {
  // 1. Non-pointer actions bypass spatial coordinate geofencing.
  if (
    action.kind === 'type' ||
    action.kind === 'hotkey' ||
    action.kind === 'open_app' ||
    action.kind === 'wait'
  ) {
    return {
      allowed: true,
      reason: `Non-pointer action "${action.kind}" is not constrained by spatial geofences`,
    };
  }

  // 2. Fast-path when no spatial fences are configured.
  if (!Array.isArray(fences) || fences.length === 0) {
    return {
      allowed: true,
      reason: 'No active spatial geofences',
    };
  }

  // 3. Fail-closed when active fences exist but displaySize is missing/invalid.
  if (!isValidDisplaySize(displaySize)) {
    const attemptedPoint =
      action.kind === 'drag'
        ? Number.isFinite(action.fromX) && Number.isFinite(action.fromY)
          ? { x: action.fromX, y: action.fromY }
          : undefined
        : Number.isFinite(action.x) && Number.isFinite(action.y)
          ? { x: action.x, y: action.y }
          : undefined;
    return {
      allowed: false,
      blockedBy: 'invalid_coords',
      reason: 'Cannot evaluate active spatial geofences without valid VM displaySize',
      ...(attemptedPoint ? { attemptedPoint } : {}),
    };
  }

  const denyFences = fences.filter((f) => f && f.kind === 'deny');
  const allowFences = fences.filter((f) => f && f.kind === 'allow');

  // 4. Drag action: validate both endpoints, deny-fence endpoint + Liang-Barsky crossing, then allow-fence endpoints.
  if (action.kind === 'drag') {
    const startNorm = normalizeDisplayPoint(action.fromX, action.fromY, displaySize);
    if (!startNorm.ok) {
      return {
        allowed: false,
        blockedBy: 'invalid_coords',
        reason: `Invalid drag start: ${startNorm.reason}`,
        ...(Number.isFinite(action.fromX) && Number.isFinite(action.fromY)
          ? { attemptedPoint: { x: action.fromX, y: action.fromY } }
          : {}),
      };
    }
    const endNorm = normalizeDisplayPoint(action.toX, action.toY, displaySize);
    if (!endNorm.ok) {
      return {
        allowed: false,
        blockedBy: 'invalid_coords',
        reason: `Invalid drag end: ${endNorm.reason}`,
        ...(Number.isFinite(action.toX) && Number.isFinite(action.toY)
          ? { attemptedPoint: { x: action.toX, y: action.toY } }
          : {}),
      };
    }

    // 4a. Deny fences take absolute priority (endpoints OR trajectory intersection).
    for (const fence of denyFences) {
      if (!isValidRect(fence.rect)) {
        return {
          allowed: false,
          blockedBy: 'deny_fence',
          fenceId: fence.id,
          fenceKind: 'deny',
          ...(fence.label ? { fenceLabel: fence.label } : {}),
          reason: `Fail-closed on malformed ${formatFenceTag(fence)}`,
          attemptedPoint: { x: action.fromX, y: action.fromY },
        };
      }
      if (pointInNormalizedRect(startNorm.nx, startNorm.ny, fence.rect)) {
        return {
          allowed: false,
          blockedBy: 'deny_fence',
          fenceId: fence.id,
          fenceKind: 'deny',
          ...(fence.label ? { fenceLabel: fence.label } : {}),
          reason: `拖拽起点命中${formatFenceTag(fence)}`,
          attemptedPoint: { x: action.fromX, y: action.fromY },
        };
      }
      if (pointInNormalizedRect(endNorm.nx, endNorm.ny, fence.rect)) {
        return {
          allowed: false,
          blockedBy: 'deny_fence',
          fenceId: fence.id,
          fenceKind: 'deny',
          ...(fence.label ? { fenceLabel: fence.label } : {}),
          reason: `拖拽终点命中${formatFenceTag(fence)}`,
          attemptedPoint: { x: action.toX, y: action.toY },
        };
      }
      const hit = intersectSegmentWithNormalizedRect(
        startNorm.nx,
        startNorm.ny,
        endNorm.nx,
        endNorm.ny,
        fence.rect,
      );
      if (hit.hit) {
        const tMid = (hit.tEnter + hit.tExit) / 2;
        const hitX = Math.round(action.fromX + tMid * (action.toX - action.fromX));
        const hitY = Math.round(action.fromY + tMid * (action.toY - action.fromY));
        return {
          allowed: false,
          blockedBy: 'deny_fence',
          fenceId: fence.id,
          fenceKind: 'deny',
          ...(fence.label ? { fenceLabel: fence.label } : {}),
          reason: `拖拽轨迹横穿${formatFenceTag(fence)}`,
          attemptedPoint: { x: hitX, y: hitY },
        };
      }
    }

    // 4b. If >=1 allow fence exists, BOTH drag endpoints must lie inside an allow fence.
    if (allowFences.length > 0) {
      const startAllowed = allowFences.some((f) => pointInNormalizedRect(startNorm.nx, startNorm.ny, f.rect));
      if (!startAllowed) {
        const firstAllow = allowFences[0]!;
        return {
          allowed: false,
          blockedBy: 'outside_allow_fence',
          fenceId: firstAllow.id,
          fenceKind: 'allow',
          ...(firstAllow.label ? { fenceLabel: firstAllow.label } : {}),
          reason: `拖拽起点 (${Math.round(action.fromX)}, ${Math.round(action.fromY)}) 位于允许工作区外`,
          attemptedPoint: { x: action.fromX, y: action.fromY },
        };
      }
      const endAllowed = allowFences.some((f) => pointInNormalizedRect(endNorm.nx, endNorm.ny, f.rect));
      if (!endAllowed) {
        const firstAllow = allowFences[0]!;
        return {
          allowed: false,
          blockedBy: 'outside_allow_fence',
          fenceId: firstAllow.id,
          fenceKind: 'allow',
          ...(firstAllow.label ? { fenceLabel: firstAllow.label } : {}),
          reason: `拖拽终点 (${Math.round(action.toX)}, ${Math.round(action.toY)}) 位于允许工作区外`,
          attemptedPoint: { x: action.toX, y: action.toY },
        };
      }
    }

    return {
      allowed: true,
      reason: 'Drag trajectory permitted by active spatial geofences',
    };
  }

  // 5. Point actions (`click`, `double_click`, `move`, `scroll`).
  const norm = normalizeDisplayPoint(action.x, action.y, displaySize);
  if (!norm.ok) {
    return {
      allowed: false,
      blockedBy: 'invalid_coords',
      reason: norm.reason,
      ...(Number.isFinite(action.x) && Number.isFinite(action.y)
        ? { attemptedPoint: { x: action.x, y: action.y } }
        : {}),
    };
  }

  // 5a. Deny fences take absolute priority.
  for (const fence of denyFences) {
    if (!isValidRect(fence.rect)) {
      return {
        allowed: false,
        blockedBy: 'deny_fence',
        fenceId: fence.id,
        fenceKind: 'deny',
        ...(fence.label ? { fenceLabel: fence.label } : {}),
        reason: `Fail-closed on malformed ${formatFenceTag(fence)}`,
        attemptedPoint: { x: action.x, y: action.y },
      };
    }
    if (pointInNormalizedRect(norm.nx, norm.ny, fence.rect)) {
      return {
        allowed: false,
        blockedBy: 'deny_fence',
        fenceId: fence.id,
        fenceKind: 'deny',
        ...(fence.label ? { fenceLabel: fence.label } : {}),
        reason: `目标点 (${Math.round(action.x)}, ${Math.round(action.y)}) 命中${formatFenceTag(fence)}`,
        attemptedPoint: { x: action.x, y: action.y },
      };
    }
  }

  // 5b. If >=1 allow fence exists, point must fall inside at least one allow fence.
  if (allowFences.length > 0) {
    const insideAllow = allowFences.some((f) => pointInNormalizedRect(norm.nx, norm.ny, f.rect));
    if (!insideAllow) {
      const firstAllow = allowFences[0]!;
      return {
        allowed: false,
        blockedBy: 'outside_allow_fence',
        fenceId: firstAllow.id,
        fenceKind: 'allow',
        ...(firstAllow.label ? { fenceLabel: firstAllow.label } : {}),
        reason: `目标点 (${Math.round(action.x)}, ${Math.round(action.y)}) 位于允许工作区外`,
        attemptedPoint: { x: action.x, y: action.y },
      };
    }
  }

  return {
    allowed: true,
    reason: 'Pointer action permitted by active spatial geofences',
  };
}
