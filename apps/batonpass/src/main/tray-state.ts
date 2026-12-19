import type { SeatPolicyMode, VmLifecycleState, VmWindowMode } from '@batonpass/protocol';
import { formatVmLifecycleLabel } from './vm-studio-state.js';
import type { GlassDisplayMode } from './window-mode.js';

export interface TraySeatSummary {
  policyMode: SeatPolicyMode;
  seatCount: number;
  pendingHoldCount: number;
  displayMode: GlassDisplayMode;
  glassPinnedOnTop?: boolean;
  mcpReady: boolean;
  vmState?: VmLifecycleState;
  vmWindowMode?: VmWindowMode;
  vmFolderChangedCount?: number;
}

export interface TrayDerivedDisplay {
  title: string;
  tooltip: string;
  statusLine: string;
  mcpLine: string;
  vmMenuLabel: string;
  vmChangesLabel: string | null;
  vmActive: boolean;
  vmPaused: boolean;
  fullModeChecked: boolean;
  miniModeChecked: boolean;
  hiddenModeChecked: boolean;
  miniModeEnabled: boolean;
  glassPinnedChecked: boolean;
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

  const vmState = summary.vmState;
  const vmActive = vmState === 'running' || vmState === 'paused';
  const vmPaused = vmState === 'paused';
  const vmStatusSuffix =
    vmState && vmState !== 'not_installed' ? `（${formatVmLifecycleLabel(vmState)}）` : '';
  const vmMenuLabel = `🖥 隔离 macOS 与文件夹授权…${vmStatusSuffix}`;
  const changedCount =
    typeof summary.vmFolderChangedCount === 'number' && Number.isFinite(summary.vmFolderChangedCount)
      ? Math.max(0, Math.floor(summary.vmFolderChangedCount))
      : 0;
  const vmChangesLabel =
    changedCount > 0 ? `⚡ 共享文件夹有 ${changedCount} 处待查看改动` : null;

  return {
    title,
    tooltip,
    statusLine,
    mcpLine,
    vmMenuLabel,
    vmChangesLabel,
    vmActive,
    vmPaused,
    fullModeChecked: summary.displayMode === 'full',
    miniModeChecked: summary.displayMode === 'mini',
    hiddenModeChecked: summary.displayMode === 'hidden',
    miniModeEnabled: summary.seatCount > 0 && summary.pendingHoldCount === 0,
    glassPinnedChecked: summary.glassPinnedOnTop !== false,
  };
}
