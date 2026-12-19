import type { SeatPolicyMode } from '@batonpass/protocol';
import type { GlassDisplayMode } from './window-mode.js';

export interface TraySeatSummary {
  policyMode: SeatPolicyMode;
  seatCount: number;
  pendingHoldCount: number;
  displayMode: GlassDisplayMode;
  mcpReady: boolean;
}

export interface TrayDerivedDisplay {
  title: string;
  tooltip: string;
  statusLine: string;
  mcpLine: string;
  fullModeChecked: boolean;
  miniModeChecked: boolean;
  hiddenModeChecked: boolean;
  miniModeEnabled: boolean;
}

/**
 * Pure Tray visual & label derivation (100% unit-testable without Electron GUI).
 * - Shows compact ` ⛨` / ` ⛨N` badge in menu bar when Commit Card HOLD approvals are pending.
 * - Clears menu bar title cleanly when idle.
 */
export function deriveTrayDisplay(summary: TraySeatSummary): TrayDerivedDisplay {
  const modeLabel = summary.policyMode === 'open-web' ? 'Open-Web 模式' : 'Strict Airlock 模式';
  const viewTag =
    summary.displayMode === 'mini'
      ? ' · 迷你浮窗'
      : summary.displayMode === 'hidden' && summary.seatCount > 0
        ? ' · 后台运行'
        : '';
  const title =
    summary.pendingHoldCount > 0
      ? summary.pendingHoldCount === 1
        ? ' ⛨'
        : ` ⛨${summary.pendingHoldCount}`
      : '';
  const holdSuffix =
    summary.pendingHoldCount > 0 ? ` · ${summary.pendingHoldCount} 项待审批` : '';
  const statusLine = `● ${modeLabel} · ${summary.seatCount} 个座席${viewTag}${holdSuffix}`;
  const mcpLine = summary.mcpReady
    ? 'MCP 自动发现已就绪 (~/.batonpass/live.json)'
    : 'MCP 自动发现初始化中…';
  const tooltip = `BatonPass — ${modeLabel} · ${summary.seatCount} 个座席${viewTag}${holdSuffix}`;

  return {
    title,
    tooltip,
    statusLine,
    mcpLine,
    fullModeChecked: summary.displayMode === 'full',
    miniModeChecked: summary.displayMode === 'mini',
    hiddenModeChecked: summary.displayMode === 'hidden',
    miniModeEnabled: summary.seatCount > 0 && summary.pendingHoldCount === 0,
  };
}
