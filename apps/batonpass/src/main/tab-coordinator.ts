import type { FloorArbiter } from '@batonpass/core';
import type { SeatState } from '@batonpass/protocol';

export interface ViewportBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function boundsEqual(a: ViewportBounds, b: ViewportBounds): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export interface TabVisibilityDecision {
  seatId: string;
  isActive: boolean;
  seatViewVisible: boolean;
  membraneVisible: boolean;
  commitCardVisible: boolean;
}

export interface SwitchTabResult {
  changed: boolean;
  previousSeatId: string | null;
  activeSeatId: string | null;
  pausedPreviousSeatId: string | null;
}

export interface RemoveTabResult {
  removed: boolean;
  wasActive: boolean;
  nextActiveSeatId: string | null;
  shouldDestroyWindow: boolean;
}

/**
 * Pure multi-tab state & security coordinator for a single shared `GlassWindowHost`.
 * Enforces:
 * - Ordered tab list with a single `activeSeatId`.
 * - At most one `Human`/`TakingOver` seat across the window: switching away from a
 *   `Human` or `TakingOver` tab immediately pauses it in `FloorArbiter`.
 * - Background tabs stay hidden (`setVisible(false)`) while keeping `Agent` CDP alive.
 * - Strictly rejects membrane & commit-card IPC from any non-active (background) tab.
 * - Closing an active tab deterministically selects its adjacent neighbor tab.
 */
export class TabWindowCoordinator {
  private readonly tabOrder: string[] = [];
  private activeSeatId: string | null = null;

  constructor(private readonly arbiter: FloorArbiter) {}

  getTabOrder(): string[] {
    return this.tabOrder.slice();
  }

  getActiveSeatId(): string | null {
    return this.activeSeatId;
  }

  hasTab(seatId: string): boolean {
    return this.tabOrder.includes(seatId);
  }

  getTabCount(): number {
    return this.tabOrder.length;
  }

  /**
   * Determines whether a newly opened tab should become active, enforcing Human sovereignty (#73 #1):
   * - Human-initiated (`[+]` button): always activates the new tab.
   * - External MCP `seat.open`: NEVER interrupts an active `Human`/`TakingOver` tab or an active Commit Card HOLD.
   */
  shouldActivateNewTab(opts: { userInitiated: boolean; activeHasHold: boolean }): boolean {
    if (this.activeSeatId === null) return true;
    if (opts.userInitiated) return true;
    if (opts.activeHasHold) return false;
    const activeSnap = this.arbiter.getSnapshot(this.activeSeatId);
    if (activeSnap && (activeSnap.state === 'Human' || activeSnap.state === 'TakingOver')) {
      return false;
    }
    return true;
  }

  /**
   * Adds a seat tab to this window. Optionally activates it (pausing any departing Human tab).
   */
  addTab(seatId: string, activate = true): SwitchTabResult {
    if (!this.tabOrder.includes(seatId)) {
      this.tabOrder.push(seatId);
    }
    if (activate || this.activeSeatId === null) {
      return this.switchActiveTab(seatId);
    }
    return {
      changed: false,
      previousSeatId: this.activeSeatId,
      activeSeatId: this.activeSeatId,
      pausedPreviousSeatId: null,
    };
  }

  /**
   * Switches the visible active tab to `targetSeatId`.
   * If the departing tab is in `Human` or `TakingOver` state, pauses it immediately
   * so no hidden tab can remain interactively focused.
   */
  switchActiveTab(targetSeatId: string): SwitchTabResult {
    if (!this.tabOrder.includes(targetSeatId)) {
      return {
        changed: false,
        previousSeatId: this.activeSeatId,
        activeSeatId: this.activeSeatId,
        pausedPreviousSeatId: null,
      };
    }

    const prevId = this.activeSeatId;
    if (prevId === targetSeatId) {
      return {
        changed: false,
        previousSeatId: prevId,
        activeSeatId: targetSeatId,
        pausedPreviousSeatId: null,
      };
    }

    let pausedPreviousSeatId: string | null = null;
    if (prevId) {
      const prevSnap = this.arbiter.getSnapshot(prevId);
      if (prevSnap && (prevSnap.state === 'Human' || prevSnap.state === 'TakingOver')) {
        this.arbiter.pauseSeat(prevId, 'tab_switched_away', 'human_takeover');
        pausedPreviousSeatId = prevId;
      }
    }

    this.activeSeatId = targetSeatId;
    return {
      changed: true,
      previousSeatId: prevId,
      activeSeatId: targetSeatId,
      pausedPreviousSeatId,
    };
  }

  /**
   * Removes a closed tab and chooses its adjacent neighbor if it was active.
   */
  removeTab(seatId: string): RemoveTabResult {
    const idx = this.tabOrder.indexOf(seatId);
    if (idx === -1) {
      return {
        removed: false,
        wasActive: false,
        nextActiveSeatId: this.activeSeatId,
        shouldDestroyWindow: this.tabOrder.length === 0,
      };
    }

    const wasActive = this.activeSeatId === seatId;
    this.tabOrder.splice(idx, 1);

    if (this.tabOrder.length === 0) {
      this.activeSeatId = null;
      return {
        removed: true,
        wasActive,
        nextActiveSeatId: null,
        shouldDestroyWindow: true,
      };
    }

    if (wasActive) {
      const nextIdx = Math.min(idx, this.tabOrder.length - 1);
      this.activeSeatId = this.tabOrder[nextIdx] ?? null;
    }

    return {
      removed: true,
      wasActive,
      nextActiveSeatId: this.activeSeatId,
      shouldDestroyWindow: false,
    };
  }

  /**
   * Security boundary (#71 #2): ONLY the currently visible active tab may emit
   * membrane pointer/wheel takeover IPC or commit-card approval IPC.
   */
  isIpcAllowedForSeat(seatId: string): boolean {
    return this.activeSeatId !== null && this.activeSeatId === seatId && this.tabOrder.includes(seatId);
  }

  /**
   * Computes deterministic view visibility flags for every tab hosted in this window.
   */
  computeVisibilities(
    getTabInfo: (seatId: string) => { state: SeatState | null; hasActiveHold: boolean } | null,
  ): TabVisibilityDecision[] {
    const out: TabVisibilityDecision[] = [];
    for (const seatId of this.tabOrder) {
      const info = getTabInfo(seatId);
      const isActive = seatId === this.activeSeatId;
      const isHumanInteractive = info?.state === 'Human' || info?.state === 'TakingOver';
      out.push({
        seatId,
        isActive,
        seatViewVisible: isActive,
        membraneVisible: isActive && !isHumanInteractive,
        commitCardVisible: isActive && Boolean(info?.hasActiveHold),
      });
    }
    return out;
  }

  /**
   * Zero-flicker two-phase visibility ordering (#83 #1):
   * Always reveals the newly active tab FIRST (`showFirst`), then hides inactive tabs (`hideSecond`),
   * eliminating the 1-frame empty transparent/white gap during tab switching.
   */
  computeOrderedVisibilityTransitions(
    getTabInfo: (seatId: string) => { state: SeatState | null; hasActiveHold: boolean } | null,
  ): {
    showFirst: TabVisibilityDecision[];
    hideSecond: TabVisibilityDecision[];
  } {
    const all = this.computeVisibilities(getTabInfo);
    const showFirst: TabVisibilityDecision[] = [];
    const hideSecond: TabVisibilityDecision[] = [];
    for (const d of all) {
      if (d.isActive) showFirst.push(d);
      else hideSecond.push(d);
    }
    return { showFirst, hideSecond };
  }
}
