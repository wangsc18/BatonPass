import test from 'node:test';
import assert from 'node:assert/strict';
import type { VmDisplaySize, VmSpatialFence } from '@batonpass/protocol';
import {
  evaluateVmSpatialGeofence,
  intersectSegmentWithNormalizedRect,
  pointInNormalizedRect,
} from '../src/vm-spatial-policy.js';

const DISPLAY: VmDisplaySize = { width: 1440, height: 900, scale: 2 };

function makeFence(
  id: string,
  kind: 'allow' | 'deny',
  nx: number,
  ny: number,
  nw: number,
  nh: number,
  label?: string,
): VmSpatialFence {
  return {
    id,
    kind,
    rect: { nx, ny, nw, nh },
    ...(label ? { label } : {}),
    createdAt: 1_700_000_000_000,
  };
}

test('evaluateVmSpatialGeofence: allows everything when no fences exist and always allows non-pointer actions', () => {
  const resNoFence = evaluateVmSpatialGeofence(
    { kind: 'click', x: 720, y: 450 },
    [],
    undefined,
  );
  assert.equal(resNoFence.allowed, true);

  const strictRed = [makeFence('f-red-all', 'deny', 0, 0, 1, 1, '全屏禁触')];
  for (const action of [
    { kind: 'type', text: 'hello' } as const,
    { kind: 'hotkey', key: 'c', modifiers: ['command'] } as const,
    { kind: 'open_app', app: 'Notes' } as const,
    { kind: 'wait', ms: 200 } as const,
  ]) {
    const res = evaluateVmSpatialGeofence(action, strictRed, DISPLAY);
    assert.equal(res.allowed, true, `Expected non-pointer action ${action.kind} to be allowed`);
  }
});

test('evaluateVmSpatialGeofence: enforces green allow fences (single & union) across click/double_click/move/scroll', () => {
  const allow1 = makeFence('allow-left', 'allow', 0.1, 0.1, 0.3, 0.4, '左侧工作区');
  const allow2 = makeFence('allow-right', 'allow', 0.6, 0.5, 0.3, 0.4, '右下工作区');

  // Inside allow1: x in [144, 576], y in [90, 450]
  assert.equal(
    evaluateVmSpatialGeofence({ kind: 'click', x: 300, y: 200 }, [allow1], DISPLAY).allowed,
    true,
  );
  assert.equal(
    evaluateVmSpatialGeofence({ kind: 'double_click', x: 144, y: 90 }, [allow1], DISPLAY).allowed,
    true,
    'Exact top-left boundary of allow fence must be permitted',
  );
  assert.equal(
    evaluateVmSpatialGeofence({ kind: 'move', x: 576, y: 450 }, [allow1], DISPLAY).allowed,
    true,
    'Exact bottom-right boundary (0.1 + 0.3 IEEE-754) of allow fence must be permitted',
  );

  // Outside allow1 -> blocked
  const outside = evaluateVmSpatialGeofence(
    { kind: 'scroll', x: 720, y: 450, deltaX: 0, deltaY: -120 },
    [allow1],
    DISPLAY,
  );
  assert.equal(outside.allowed, false);
  assert.equal(outside.blockedBy, 'outside_allow_fence');
  assert.equal(outside.fenceId, 'allow-left');
  assert.equal(outside.fenceKind, 'allow');
  assert.deepEqual(outside.attemptedPoint, { x: 720, y: 450 });

  // Union of multiple allow fences: point in allow2 allowed, point in gap blocked
  assert.equal(
    evaluateVmSpatialGeofence({ kind: 'click', x: 1080, y: 630 }, [allow1, allow2], DISPLAY).allowed,
    true,
  );
  const gap = evaluateVmSpatialGeofence({ kind: 'click', x: 720, y: 450 }, [allow1, allow2], DISPLAY);
  assert.equal(gap.allowed, false);
  assert.equal(gap.blockedBy, 'outside_allow_fence');
});

test('evaluateVmSpatialGeofence: enforces red deny fences and red-beats-green overlap precedence', () => {
  const bigGreen = makeFence('allow-all', 'allow', 0.05, 0.05, 0.9, 0.9, '工作大区');
  const innerRed = makeFence('deny-send', 'deny', 0.4, 0.4, 0.2, 0.2, '发送按钮禁区');

  // Inside green & outside red -> allowed
  assert.equal(
    evaluateVmSpatialGeofence({ kind: 'click', x: 200, y: 200 }, [bigGreen, innerRed], DISPLAY).allowed,
    true,
  );

  // Inside overlap of green and red -> RED WINS
  const hitRed = evaluateVmSpatialGeofence(
    { kind: 'click', x: 720, y: 450 },
    [bigGreen, innerRed],
    DISPLAY,
  );
  assert.equal(hitRed.allowed, false);
  assert.equal(hitRed.blockedBy, 'deny_fence');
  assert.equal(hitRed.fenceId, 'deny-send');
  assert.equal(hitRed.fenceKind, 'deny');
  assert.equal(hitRed.fenceLabel, '发送按钮禁区');
  assert.deepEqual(hitRed.attemptedPoint, { x: 720, y: 450 });

  // Exact border of red zone -> fail-closed BLOCKED
  const borderRed = evaluateVmSpatialGeofence(
    { kind: 'move', x: 576, y: 360 }, // nx = 0.4, ny = 0.4
    [bigGreen, innerRed],
    DISPLAY,
  );
  assert.equal(borderRed.allowed, false);
  assert.equal(borderRed.blockedBy, 'deny_fence');
});

test('evaluateVmSpatialGeofence: Liang-Barsky drag trajectory intersection blocks crossing red zone and out-of-green endpoints', () => {
  const redCenter = makeFence('deny-mid', 'deny', 0.4, 0.4, 0.2, 0.2, '中间红区');
  const greenAll = makeFence('allow-wide', 'allow', 0.1, 0.1, 0.8, 0.8, '大绿区');

  // 1. Horizontal drag starting left of red, ending right of red -> crosses red -> BLOCKED
  const horizCross = evaluateVmSpatialGeofence(
    { kind: 'drag', fromX: 288, fromY: 450, toX: 1152, toY: 450 }, // (0.2, 0.5) -> (0.8, 0.5)
    [greenAll, redCenter],
    DISPLAY,
  );
  assert.equal(horizCross.allowed, false);
  assert.equal(horizCross.blockedBy, 'deny_fence');
  assert.equal(horizCross.fenceId, 'deny-mid');
  // Attempted point should flash right on the crossed red zone center (720, 450)
  assert.deepEqual(horizCross.attemptedPoint, { x: 720, y: 450 });

  // 2. Diagonal drag crossing corner of red zone -> BLOCKED
  const diagCross = evaluateVmSpatialGeofence(
    { kind: 'drag', fromX: 432, fromY: 270, toX: 1008, toY: 630 }, // (0.3, 0.3) -> (0.7, 0.7)
    [redCenter],
    DISPLAY,
  );
  assert.equal(diagCross.allowed, false);
  assert.equal(diagCross.blockedBy, 'deny_fence');

  // 3. Drag strictly above red zone (inside green) -> ALLOWED
  const safeAbove = evaluateVmSpatialGeofence(
    { kind: 'drag', fromX: 288, fromY: 200, toX: 1152, toY: 200 },
    [greenAll, redCenter],
    DISPLAY,
  );
  assert.equal(safeAbove.allowed, true);

  // 4. Collinear line whose extension would hit red, but segment stops before red -> ALLOWED
  const stopsBefore = evaluateVmSpatialGeofence(
    { kind: 'drag', fromX: 200, fromY: 450, toX: 500, toY: 450 }, // nx 0.139 -> 0.347 (< 0.4)
    [greenAll, redCenter],
    DISPLAY,
  );
  assert.equal(stopsBefore.allowed, true);

  // 5. Drag starting in green but ending outside green -> BLOCKED (outside_allow_fence)
  const endOut = evaluateVmSpatialGeofence(
    { kind: 'drag', fromX: 288, fromY: 200, toX: 1400, toY: 200 },
    [greenAll],
    DISPLAY,
  );
  assert.equal(endOut.allowed, false);
  assert.equal(endOut.blockedBy, 'outside_allow_fence');
  assert.deepEqual(endOut.attemptedPoint, { x: 1400, y: 200 });

  // 6. Drag starting inside red zone -> BLOCKED with start point
  const startInRed = evaluateVmSpatialGeofence(
    { kind: 'drag', fromX: 720, fromY: 450, toX: 288, toY: 200 },
    [redCenter],
    DISPLAY,
  );
  assert.equal(startInRed.allowed, false);
  assert.equal(startInRed.blockedBy, 'deny_fence');
  assert.deepEqual(startInRed.attemptedPoint, { x: 720, y: 450 });
});

test('evaluateVmSpatialGeofence: fails closed on NaN, Infinity, out-of-viewport coords, or missing displaySize when fences exist', () => {
  const redEdge = [makeFence('deny-left', 'deny', 0, 0, 0.2, 1.0, '左边缘禁区')];

  // Missing / zero displaySize when fences exist -> fail-closed
  const noDisplay = evaluateVmSpatialGeofence({ kind: 'click', x: 720, y: 450 }, redEdge, undefined);
  assert.equal(noDisplay.allowed, false);
  assert.equal(noDisplay.blockedBy, 'invalid_coords');

  const zeroDisplay = evaluateVmSpatialGeofence(
    { kind: 'click', x: 720, y: 450 },
    redEdge,
    { width: 0, height: 900, scale: 2 },
  );
  assert.equal(zeroDisplay.allowed, false);
  assert.equal(zeroDisplay.blockedBy, 'invalid_coords');

  // NaN / Infinity coords -> fail-closed
  const nanClick = evaluateVmSpatialGeofence({ kind: 'click', x: Number.NaN, y: 450 }, redEdge, DISPLAY);
  assert.equal(nanClick.allowed, false);
  assert.equal(nanClick.blockedBy, 'invalid_coords');

  // Negative coordinate (prevents CGEvent clamp-into-left-edge-deny-zone bypass!) -> fail-closed
  const negClick = evaluateVmSpatialGeofence({ kind: 'click', x: -10, y: 450 }, redEdge, DISPLAY);
  assert.equal(negClick.allowed, false);
  assert.equal(negClick.blockedBy, 'invalid_coords');

  // Coordinate beyond display width -> fail-closed
  const overClick = evaluateVmSpatialGeofence({ kind: 'click', x: 1441, y: 450 }, redEdge, DISPLAY);
  assert.equal(overClick.allowed, false);
  assert.equal(overClick.blockedBy, 'invalid_coords');

  // Direct geometry helper sanity checks
  assert.equal(pointInNormalizedRect(0.3, 0.3, { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 }), true);
  assert.equal(
    intersectSegmentWithNormalizedRect(0.1, 0.5, 0.9, 0.5, { nx: 0.4, ny: 0.4, nw: 0.2, nh: 0.2 }).hit,
    true,
  );
  assert.equal(
    intersectSegmentWithNormalizedRect(0.1, 0.1, 0.9, 0.1, { nx: 0.4, ny: 0.4, nw: 0.2, nh: 0.2 }).hit,
    false,
  );
});
